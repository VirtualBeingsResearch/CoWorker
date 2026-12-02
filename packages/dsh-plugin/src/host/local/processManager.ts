import { createRequire } from 'node:module'
import { existsSync, mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DshLlmBridgeServer, type LlmAdapter } from './llmBridge.js'

export type LocalCoworkerState = 'stopped' | 'starting' | 'running' | 'error'

export interface LocalLauncherOptions {
  dataDir: string
  workspaceRoot?: string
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

function defaultEntryPoint(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const sibling = path.join(here, 'coworker-cli.js')
  if (existsSync(sibling)) return sibling
  try {
    const require = createRequire(import.meta.url)
    const serverEntry = require.resolve('@coworker/server')
    const cli = path.join(path.dirname(serverEntry), 'cli.js')
    return existsSync(cli) ? cli : undefined
  } catch {
    return undefined
  }
}

async function loadLauncher(): Promise<LocalCoworkerLauncher> {
  const server = (await import('@coworker/server')) as {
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

  constructor(options: LocalCoworkerManagerOptions) {
    this.options = options
    this.bridge = options.bridge ?? null
  }

  get state(): LocalCoworkerState {
    return this.stateValue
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
      const handle = await launcher({
        dataDir: this.options.dataDir,
        ...(this.options.workspaceRoot ? { workspaceRoot: this.options.workspaceRoot } : {}),
        adminToken: this.adminTokenValue,
        ...(bridgeInfo && bridgeInfo.url
          ? {
              upstreamLlm: {
                url: bridgeInfo.url,
                token: bridgeInfo.token,
                model: 'dsh-default',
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
        model: bridgeInfo?.model ?? 'dsh-default',
        providerName: bridgeInfo?.providerName ?? 'dsh-bridge',
      },
      logs: [...this.logs],
      lastError: this.lastErrorValue,
    }
  }
}
