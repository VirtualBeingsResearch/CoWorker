import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DshLlmBridgeServer, type LlmAdapter } from './llmBridge.js'

export type LocalCoworkerState = 'stopped' | 'starting' | 'running' | 'error'

export interface LocalLauncherOptions {
  dataDir: string
  workspaceRoot?: string
  /** Preferred fixed loopback port; 0/omitted lets the OS choose. */
  port?: number
  communicationToken?: string
  adminToken?: string
  upstreamLlm?: {
    url: string
    token: string
    model?: string
    providerName?: string
  }
  autoRestart?: boolean
  entryPoint?: string
  startupTimeoutMs?: number
}

export interface LocalCoworkerHandleLike {
  readonly url: string
  readonly port: number
  readonly communicationToken: string
  readonly pid: number
  stop(): Promise<void>
  waitUntilExit(): Promise<number | null>
  onEvent(listener: (event: { type: string; [key: string]: unknown }) => void): () => void
}

export type LocalCoworkerLauncher = (
  options: LocalLauncherOptions,
) => Promise<LocalCoworkerHandleLike>

export interface LocalCoworkerManagerOptions {
  readonly dshHome: string
  readonly instanceId: string
  readonly dataDir: string
  readonly workspaceRoot?: string
  /** User-configured fixed port; omitted means a stable auto-allocated port. */
  readonly port?: number
  /**
   * DSH model (`<provider>/<model>` or `dsh-default`) the child should use for
   * its `dsh-bridge` provider. Omitted follows DSH's global default model.
   */
  readonly model?: string
  readonly autoRestart?: boolean
  readonly entryPoint?: string
  readonly startupTimeoutMs?: number
  readonly llm?: LlmAdapter
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
  /** Test seam; the real manager dynamically imports `launchLocalCoworker`. */
  readonly launcher?: LocalCoworkerLauncher
  readonly bridge?: DshLlmBridgeServer
}

export interface LocalCoworkerDiagnosis {
  readonly state: LocalCoworkerState
  readonly instanceId: string
  readonly dataDir: string
  readonly url: string | null
  readonly port: number | null
  readonly pid: number | null
  readonly llmBridge: {
    readonly state: string
    readonly url: string | null
    readonly model: string
    readonly providerName: string
  }
  readonly logs: readonly string[]
  readonly lastError: string | null
}

const LOG_LIMIT = 200
const RESTART_DELAY_MS = 1_500
const LOCAL_PORT_START = 18_760
const LOCAL_PORT_RANGE = 1_000
const LOCAL_PORT_ATTEMPTS = 20
const LOCAL_PORT_FILE = '.local-port'

function validPort(value: unknown): number | undefined {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined
}

/**
 * Deterministic preferred port for an instance, used only when neither the
 * user nor the remembered port file supplies one. FNV-1a keeps the mapping
 * stable across processes and Node versions.
 */
function preferredPort(instanceId: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < instanceId.length; index += 1) {
    hash ^= instanceId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return LOCAL_PORT_START + (hash % LOCAL_PORT_RANGE)
}

function rememberedPort(dataDir: string): number | undefined {
  try {
    return validPort(readFileSync(path.join(dataDir, LOCAL_PORT_FILE), 'utf8').trim())
  } catch {
    return undefined
  }
}

/** Persist the actually bound port so later restarts keep the exact same one. */
function persistPort(dataDir: string, port: number): void {
  if (!validPort(port)) return
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(path.join(dataDir, LOCAL_PORT_FILE), String(port), 'utf8')
  } catch {
    // A read-only data directory must not prevent the child from running.
  }
}

/** Ask the OS whether a loopback port can be bound right now. */
function portAvailable(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = createServer()
    const settle = (available: boolean): void => {
      server.removeAllListeners()
      resolve(available)
    }
    server.once('error', () => settle(false))
    server.once('listening', () => {
      server.close(() => settle(true))
    })
    try {
      server.listen(port, '127.0.0.1')
    } catch {
      settle(false)
    }
  })
}

/**
 * Choose a loopback port before spawning:
 * 1. an explicit `options.port`, else the persisted `<dataDir>/.local-port`,
 *    else a deterministic hash of the instance id;
 * 2. probe that port and up to 20 subsequent candidates;
 * 3. fall back to 0 (OS-assigned) when every candidate is occupied.
 */
async function resolveLaunchPort(options: LocalCoworkerManagerOptions): Promise<number> {
  const explicit = validPort(options.port)
  const remembered = explicit === undefined ? rememberedPort(options.dataDir) : undefined
  const direct = explicit ?? remembered
  if (direct !== undefined) {
    for (let offset = 0; offset <= LOCAL_PORT_ATTEMPTS; offset += 1) {
      const candidate = direct + offset
      if (candidate > 65535) break
      if (await portAvailable(candidate)) return candidate
    }
    return 0
  }
  const preferred = preferredPort(options.instanceId)
  for (let offset = 0; offset <= LOCAL_PORT_ATTEMPTS; offset += 1) {
    const candidate =
      LOCAL_PORT_START + ((preferred - LOCAL_PORT_START + offset) % LOCAL_PORT_RANGE)
    if (await portAvailable(candidate)) return candidate
  }
  return 0
}

/**
 * Resolve the bundled CoWorker CLI entry without requiring `@coworker/server`
 * to exist in `node_modules`.
 *
 * In a packaged `dist-pkg` install the Host bundle and `coworker-cli.js` are
 * siblings under `dist/`; from a source checkout or test run the built CLI is
 * one or more directories above `src/host/local/`.
 */
export function resolveLocalEntryPoint(moduleUrl: string = import.meta.url): string | undefined {
  const here = path.dirname(fileURLToPath(moduleUrl))
  const bases = [
    here,
    path.resolve(here, '..'),
    path.resolve(here, '..', '..'),
    path.resolve(here, '..', '..', '..'),
  ]
  const relatives = [
    'coworker-cli.js',
    path.join('dist', 'coworker-cli.js'),
    path.join('dist-pkg', 'dist', 'coworker-cli.js'),
  ]
  for (const base of bases) {
    for (const relative of relatives) {
      const candidate = path.join(base, relative)
      if (existsSync(candidate)) return candidate
    }
  }
  try {
    const require = createRequire(moduleUrl)
    const serverEntry = require.resolve('@coworker/server')
    for (const name of ['coworker-cli.js', 'cli.js']) {
      const cli = path.join(path.dirname(serverEntry), name)
      if (existsSync(cli)) return cli
    }
  } catch {
    // Packaged installs intentionally have no @coworker/server dependency.
  }
  return undefined
}

function defaultEntryPoint(): string | undefined {
  return resolveLocalEntryPoint()
}

/**
 * Load the child launch helper.
 *
 * `build.mjs` emits `dist/local-host.js` (a bundled copy of the server's
 * loopback launcher). Prefer it so a standalone package never resolves the
 * workspace-only `@coworker/server`; source/test runs fall back to the
 * workspace import.
 */
async function loadLauncher(): Promise<LocalCoworkerLauncher> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bundled = path.join(here, 'local-host.js')
  if (existsSync(bundled)) {
    const local = (await import(pathToFileURL(bundled).href)) as {
      launchLocalCoworker: (options: LocalLauncherOptions) => Promise<LocalCoworkerHandleLike>
    }
    if (typeof local.launchLocalCoworker !== 'function') {
      throw new Error(`local CoWorker launcher is incomplete: ${bundled}`)
    }
    return (options) => local.launchLocalCoworker(options)
  }
  // Keep the workspace fallback dynamic and non-literal: a source run can
  // resolve the package, while esbuild must not inline the server package
  // index (it re-exports `cli.ts`, whose entrypoint guard would otherwise run
  // the CoWorker supervisor inside the DSH Host process).
  const workspace = ['@coworker', 'server'].join('/')
  const server = (await import(workspace)) as {
    launchLocalCoworker: (options: LocalLauncherOptions) => Promise<LocalCoworkerHandleLike>
  }
  return (options) => server.launchLocalCoworker(options)
}

/**
 * Owns one local Coworker child process and the loopback LLM bridge it uses.
 *
 * The data directory is isolated per instance, the child is spawned with
 * `launchLocalCoworker()`, and disposal stops both the child and the bridge so
 * no orphan process survives a plugin reload.
 */
export class LocalCoworkerManager {
  private readonly options: LocalCoworkerManagerOptions
  private bridge: DshLlmBridgeServer | null
  private handle: LocalCoworkerHandleLike | null = null
  private stateValue: LocalCoworkerState = 'stopped'
  private lastErrorValue: string | null = null
  private readonly logs: string[] = []
  private stopping = false
  private restartTimer: NodeJS.Timeout | null = null
  private unsubscribe: (() => void) | null = null
  private exitHook: (() => void) | null = null
  private adminTokenValue = ''
  private statusListener: ((state: LocalCoworkerState) => void) | null = null
  private modelValue: string

  constructor(options: LocalCoworkerManagerOptions) {
    this.options = options
    this.bridge = options.bridge ?? null
    this.modelValue = options.model?.trim() || 'dsh-default'
  }

  get state(): LocalCoworkerState {
    return this.stateValue
  }

  /** Model passed to the next child start (`dsh-default` means follow DSH). */
  get model(): string {
    return this.modelValue
  }

  /**
   * Update the model used by future launches. A running child keeps its current
   * model until the caller hot-switches or restarts it.
   */
  setModel(model: string): void {
    this.modelValue = model.trim() || 'dsh-default'
  }

  get url(): string | null {
    return this.handle?.url ?? null
  }

  get communicationToken(): string | null {
    return this.handle?.communicationToken ?? null
  }

  get adminToken(): string | null {
    return this.adminTokenValue || null
  }

  get pid(): number | null {
    return this.handle?.pid || null
  }

  onStatus(listener: (state: LocalCoworkerState) => void): () => void {
    this.statusListener = listener
    return () => {
      if (this.statusListener === listener) this.statusListener = null
    }
  }

  private setState(state: LocalCoworkerState, detail?: string): void {
    this.stateValue = state
    if (detail) this.pushLog(`[${state}] ${detail}`)
    else this.pushLog(`[${state}]`)
    this.statusListener?.(state)
  }

  private pushLog(line: string): void {
    const timestamp = new Date().toISOString()
    this.logs.push(`${timestamp} ${line}`)
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT)
  }

  async start(): Promise<LocalCoworkerDiagnosis> {
    if (this.stateValue === 'running' || this.stateValue === 'starting') return this.diagnose()
    this.stopping = false
    this.lastErrorValue = null
    this.setState('starting', `starting local Coworker ${this.options.instanceId}`)
    try {
      mkdirSync(this.options.dataDir, { recursive: true })
      if (!this.bridge && this.options.llm) {
        this.bridge = new DshLlmBridgeServer({
          llm: this.options.llm,
          sessionId: `coworker-local:${this.options.instanceId}`,
          ...(this.options.logger ? { logger: this.options.logger } : {}),
        })
      }
      if (this.bridge && this.bridge.info.state !== 'running') {
        await this.bridge.start()
      }
      const launcher = this.options.launcher ?? (await loadLauncher())
      const entryPoint = this.options.entryPoint ?? defaultEntryPoint()
      this.adminTokenValue = randomBytes(32).toString('base64url')
      const bridgeInfo = this.bridge?.info
      const port = await resolveLaunchPort(this.options)
      const handle = await launcher({
        dataDir: this.options.dataDir,
        ...(this.options.workspaceRoot ? { workspaceRoot: this.options.workspaceRoot } : {}),
        port,
        adminToken: this.adminTokenValue,
        ...(bridgeInfo && bridgeInfo.url
          ? {
              upstreamLlm: {
                url: bridgeInfo.url,
                token: bridgeInfo.token,
                model: this.modelValue,
                providerName: 'dsh-bridge',
              },
            }
          : {}),
        autoRestart: this.options.autoRestart === true,
        ...(entryPoint ? { entryPoint } : {}),
        ...(this.options.startupTimeoutMs !== undefined
          ? { startupTimeoutMs: this.options.startupTimeoutMs }
          : {}),
      })
      if (this.stopping) {
        await handle.stop().catch(() => {})
        this.setState('stopped', 'start cancelled')
        return this.diagnose()
      }
      this.handle = handle
      persistPort(this.options.dataDir, handle.port)
      this.setState('running', `local Coworker ready at ${handle.url}`)
      this.unsubscribe = handle.onEvent((event) => {
        this.pushLog(`event ${event.type}${event['error'] ? `: ${String(event['error'])}` : ''}`)
        if (event.type === 'coworker:restart') this.setState('starting', 'child requested restart')
        if (event.type === 'coworker:error') this.lastErrorValue = String(event['error'] ?? '')
      })
      this.installExitHook(handle)
      void handle.waitUntilExit().then((code) => {
        if (this.handle !== handle) return
        this.handle = null
        this.unsubscribe?.()
        this.unsubscribe = null
        if (this.stopping) {
          this.setState('stopped')
          return
        }
        this.pushLog(`child exited (code=${code ?? 'null'})`)
        if (this.options.autoRestart === true) {
          this.setState('starting', 'restarting after child exit')
          this.scheduleRestart()
        } else {
          this.lastErrorValue = `local Coworker exited (code=${code ?? 'null'})`
          this.setState('error', this.lastErrorValue)
        }
      })
      return this.diagnose()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastErrorValue = message
      this.setState('error', message)
      await this.bridge?.close().catch(() => {})
      this.bridge = null
      return this.diagnose()
    }
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopping) return
      this.stateValue = 'stopped'
      void this.start()
    }, RESTART_DELAY_MS)
    this.restartTimer.unref?.()
  }

  private installExitHook(handle: LocalCoworkerHandleLike): void {
    this.removeExitHook()
    const hook = (): void => {
      if (handle.pid > 0) {
        try {
          process.kill(handle.pid, 'SIGKILL')
        } catch {
          // already gone
        }
      }
    }
    this.exitHook = hook
    process.once('exit', hook)
  }

  private removeExitHook(): void {
    if (!this.exitHook) return
    process.off('exit', this.exitHook)
    this.exitHook = null
  }

  async stop(): Promise<LocalCoworkerDiagnosis> {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const handle = this.handle
    this.handle = null
    if (handle) {
      this.unsubscribe?.()
      this.unsubscribe = null
      await handle.stop().catch((error: unknown) => {
        this.pushLog(`stop failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    this.removeExitHook()
    await this.bridge?.close().catch(() => {})
    this.bridge = null
    this.adminTokenValue = ''
    this.setState('stopped')
    return this.diagnose()
  }

  async dispose(): Promise<void> {
    await this.stop()
  }

  diagnose(): LocalCoworkerDiagnosis {
    const bridgeInfo = this.bridge?.info
    return {
      state: this.stateValue,
      instanceId: this.options.instanceId,
      dataDir: this.options.dataDir,
      url: this.handle?.url ?? null,
      port: this.handle?.port ?? null,
      pid: this.handle?.pid || null,
      llmBridge: {
        state: bridgeInfo?.state ?? 'disabled',
        url: bridgeInfo?.url || null,
        model: this.modelValue,
        providerName: bridgeInfo?.providerName ?? 'dsh-bridge',
      },
      logs: [...this.logs],
      lastError: this.lastErrorValue,
    }
  }
}
