import { fork, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getLogger } from '@coworker/core'

const log = getLogger('server.localHost')

/** How long a stopped child may take to exit before it is killed. */
const STOP_TIMEOUT_MS = 5_000
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000
const DEFAULT_PROFILE = 'local-dsh'
const WORKER_ENV = 'COWORKER_INTERNAL_WORKER'
const STARTUP_REASON_ENV = 'COWORKER_STARTUP_REASON'
const UPSTREAM_ENV_KEYS = [
  'COWORKER_UPSTREAM_LLM_URL',
  'COWORKER_UPSTREAM_LLM_TOKEN',
  'COWORKER_UPSTREAM_LLM_MODEL',
  'COWORKER_UPSTREAM_LLM_PROVIDER',
  'COWORKER_UPSTREAM_LLM_ALLOW_REMOTE',
] as const

export interface LocalUpstreamLlm {
  /** OpenAI-compatible endpoint exposed by the host (usually loopback). */
  url: string
  token: string
  model?: string
  providerName?: string
}

export interface LaunchLocalCoworkerOptions {
  /** Isolated runtime data directory (`COWORKER_DATA_DIR`). */
  dataDir: string
  /** Workspace the child works in (`COWORKER_WORKSPACE_PATH`, and its cwd). */
  workspaceRoot?: string
  /** Communication token; generated when omitted. */
  communicationToken?: string
  /** Optional administrator token (`ADMIN__TOKEN`). */
  adminToken?: string
  /** Host-provided OpenAI-compatible endpoint registered as `dsh-bridge`. */
  upstreamLlm?: LocalUpstreamLlm
  /** Runtime profile; defaults to `local-dsh`. */
  profile?: string
  /**
   * Preferred loopback API port. Omitted or invalid values let the OS choose
   * an ephemeral port; callers that need a stable port pass the probed value.
   */
  port?: number
  /** How long to wait for `coworker:ready`; defaults to 20000ms. */
  startupTimeoutMs?: number
  /**
   * When the child sends `{ type: 'coworker:restart' }`, wait for it to exit
   * and start a new child. The returned handle keeps reporting the live URL.
   */
  autoRestart?: boolean
  /** Overrides the CLI entry; defaults to `cli.js` beside this module. */
  entryPoint?: string
}

export interface LocalCoworkerLaunchPlan {
  entryPoint: string
  args: string[]
  env: NodeJS.ProcessEnv
  communicationToken: string
  cwd: string | null
}

export interface LocalCoworkerEvent {
  type: string
  [key: string]: unknown
}

export interface LocalCoworkerHandle {
  /** URL of the current child (updates across an auto-restart). */
  readonly url: string
  readonly port: number
  readonly communicationToken: string
  /** PID of the current child; 0 after it exits. */
  readonly pid: number
  /** Gracefully stops the child; waits for it to exit. */
  stop(): Promise<void>
  /** Resolves with the final exit code (null when killed by a signal). */
  waitUntilExit(): Promise<number | null>
  /** Subscribes to IPC/ready/exit events; returns an unsubscribe function. */
  onEvent(listener: (event: LocalCoworkerEvent) => void): () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function defaultEntryPoint(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js')
}

/**
 * Assemble the child environment and arguments for `launchLocalCoworker`.
 *
 * Exposed so a host can inspect (or log) exactly what it is about to start.
 * Every runtime value that would make the child write outside `dataDir` is
 * replaced, and a generated communication token keeps the loopback API
 * authenticated.
 */
export function buildLocalCoworkerLaunchPlan(
  options: LaunchLocalCoworkerOptions,
): LocalCoworkerLaunchPlan {
  const dataDir = options.dataDir?.trim()
  if (!dataDir) throw new Error('launchLocalCoworker requires a dataDir')
  const profile = options.profile?.trim() || DEFAULT_PROFILE
  const communicationToken =
    options.communicationToken?.trim() || randomBytes(32).toString('base64url')
  const workspaceRoot = options.workspaceRoot?.trim() || ''
  const entryPoint = options.entryPoint?.trim() || defaultEntryPoint()
  const port =
    Number.isInteger(options.port) && options.port! > 0 && options.port! <= 65535
      ? options.port!
      : 0

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env[STARTUP_REASON_ENV]
  for (const key of UPSTREAM_ENV_KEYS) delete env[key]
  env['COWORKER_PROFILE'] = profile
  env['COWORKER_DATA_DIR'] = path.resolve(dataDir)
  env['API__HOST'] = '127.0.0.1'
  // Port 0 lets the OS choose; a stable port is probed by the Host first.
  env['API__PORT'] = String(port)
  env['API__COMMUNICATION_TOKEN'] = communicationToken
  // A local host answers the IPC-ready/restart protocol instead of the
  // independent supervisor process the CLI starts by default.
  env[WORKER_ENV] = '1'
  if (workspaceRoot) env['COWORKER_WORKSPACE_PATH'] = workspaceRoot
  if (options.adminToken?.trim()) env['ADMIN__TOKEN'] = options.adminToken.trim()

  const upstream = options.upstreamLlm
  if (upstream) {
    if (!upstream.url?.trim() || !upstream.token?.trim()) {
      throw new Error('upstreamLlm requires both a url and a token')
    }
    env['COWORKER_UPSTREAM_LLM_URL'] = upstream.url.trim()
    env['COWORKER_UPSTREAM_LLM_TOKEN'] = upstream.token.trim()
    if (upstream.model?.trim()) env['COWORKER_UPSTREAM_LLM_MODEL'] = upstream.model.trim()
    if (upstream.providerName?.trim()) {
      env['COWORKER_UPSTREAM_LLM_PROVIDER'] = upstream.providerName.trim()
    }
  }

  return {
    entryPoint,
    args: ['--profile', profile, '--host', '127.0.0.1', '--port', String(port), '--no-supervisor'],
    env,
    communicationToken,
    cwd: workspaceRoot || null,
  }
}

/**
 * Launch a CoWorker server as a plain Node.js child process, without Electron.
 *
 * The child stays isolated in `dataDir`, binds the requested loopback port (or
 * an ephemeral one), and reports readiness over the standard IPC channel. This
 * is the CoWorker side of the DSH plugin/Workbench managed-process contract.
 */
export async function launchLocalCoworker(
  options: LaunchLocalCoworkerOptions,
): Promise<LocalCoworkerHandle> {
  const plan = buildLocalCoworkerLaunchPlan(options)
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const autoRestart = options.autoRestart === true

  const listeners = new Set<(event: LocalCoworkerEvent) => void>()
  const exitWaiters = new Set<(code: number | null) => void>()
  let child: ChildProcess | null = null
  let url = ''
  let port = 0
  let pid = 0
  let exiting = false
  let exitCode: number | null = null
  let stopping = false
  let restartAfterExit = false
  let stopWaiter: (() => void) | null = null

  function emit(event: LocalCoworkerEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (err) {
        log.warn('local host event listener failed, ignored:', err)
      }
    }
  }

  function settleExit(code: number | null): void {
    exiting = true
    exitCode = code
    pid = 0
    for (const waiter of [...exitWaiters]) waiter(code)
    exitWaiters.clear()
    stopWaiter?.()
    stopWaiter = null
  }

  function spawnChild(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const proc = fork(plan.entryPoint, plan.args, {
        env: plan.env,
        ...(plan.cwd ? { cwd: plan.cwd } : {}),
        // The child's console output belongs to the host's console; only IPC is
        // a private channel.
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      })
      child = proc
      pid = proc.pid ?? 0
      let ready = false
      let failed = false
      const fail = (error: Error): void => {
        if (failed) return
        failed = true
        clearTimeout(timer)
        reject(error)
      }
      const timer = setTimeout(() => {
        fail(
          new Error(
            `Timed out waiting for CoWorker to report readiness after ${startupTimeoutMs}ms`,
          ),
        )
        proc.kill('SIGKILL')
      }, startupTimeoutMs)
      timer.unref?.()

      proc.on('message', (message: unknown) => {
        if (!isRecord(message) || typeof message['type'] !== 'string') return
        emit(message as LocalCoworkerEvent)
        if (message['type'] === 'coworker:restart') {
          restartAfterExit = autoRestart
          return
        }
        if (message['type'] !== 'coworker:ready') return
        const nextUrl = typeof message['url'] === 'string' ? message['url'] : ''
        const nextPort = typeof message['port'] === 'number' ? message['port'] : 0
        if (!nextUrl || !nextPort) return
        url = nextUrl
        port = nextPort
        if (!ready) {
          ready = true
          clearTimeout(timer)
          resolve()
        }
      })

      proc.on('error', (err) => {
        emit({ type: 'coworker:error', error: err.message })
        fail(err)
      })

      proc.on('exit', (code, signal) => {
        clearTimeout(timer)
        emit({ type: 'coworker:exit', code, signal })
        if (child === proc) child = null
        fail(
          new Error(
            `CoWorker exited before reporting readiness ` +
              `(code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
          ),
        )
        const restart = restartAfterExit && !stopping
        restartAfterExit = false
        if (restart) {
          spawnChild().catch((err: unknown) => {
            emit({
              type: 'coworker:restart_failed',
              error: err instanceof Error ? err.message : String(err),
            })
            settleExit(code)
          })
          return
        }
        settleExit(code)
      })
    })
  }

  await spawnChild()

  const handle: LocalCoworkerHandle = {
    get url() {
      return url
    },
    get port() {
      return port
    },
    communicationToken: plan.communicationToken,
    get pid() {
      return pid
    },
    async stop() {
      stopping = true
      const proc = child
      if (!proc) return
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {
            // already gone
          }
          resolve()
        }, STOP_TIMEOUT_MS)
        timer.unref?.()
        stopWaiter = () => {
          clearTimeout(timer)
          resolve()
        }
        try {
          proc.kill('SIGTERM')
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    },
    waitUntilExit() {
      if (exiting) return Promise.resolve(exitCode)
      return new Promise<number | null>((resolve) => {
        exitWaiters.add(resolve)
      })
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return handle
}
