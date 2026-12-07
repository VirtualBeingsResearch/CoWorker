import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { record, WorkbenchError } from './contracts.js'

const PROFILE = 'local-dsh'
const STARTUP_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 5_000
const CHILD_ENV =
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_.*|TZ)$/i

export interface LocalChild {
  readonly origin: Promise<string>
  readonly communicationToken: string
  readonly workspace: string
  readonly done: Promise<void>
  stop(): Promise<void>
}

interface LaunchOptions {
  entryPoint: string
  dataDirectory: string
  adminToken: string
  upstream?: { url: string; token: string }
}

function childEnvironment(
  options: LaunchOptions,
  workspace: string,
  communicationToken: string,
): NodeJS.ProcessEnv {
  // The child needs the operating system environment, but must not inherit DSH
  // model credentials, Node preloads or arbitrary Coworker config overrides.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => CHILD_ENV.test(key)))
  if (process.versions.electron) env['ELECTRON_RUN_AS_NODE'] = '1'
  Object.assign(env, {
    COWORKER_INTERNAL_WORKER: '1',
    COWORKER_INTERNAL_DSH_WORKBENCH: '1',
    COWORKER_IGNORE_DOTENV: '1',
    COWORKER_PROFILE: PROFILE,
    COWORKER_DATA_DIR: options.dataDirectory,
    COWORKER_WORKSPACE_PATH: workspace,
    API__HOST: '127.0.0.1',
    API__PORT: '0',
    API__COMMUNICATION_TOKEN: communicationToken,
    ADMIN__TOKEN: options.adminToken,
  })
  if (options.upstream) {
    env['COWORKER_UPSTREAM_LLM_URL'] = options.upstream.url
    env['COWORKER_UPSTREAM_LLM_TOKEN'] = options.upstream.token
    env['COWORKER_UPSTREAM_LLM_MODEL'] = 'dsh-workbench'
  }
  return env
}

function sendShutdown(child: ChildProcess): void {
  // CoWorker's managed worker handles IPC disconnect on Windows as well as POSIX.
  if (child.connected) child.disconnect()
  else child.kill('SIGTERM')
}

export async function launchLocal(
  options: LaunchOptions,
  signal: AbortSignal,
): Promise<LocalChild> {
  if (!path.isAbsolute(options.entryPoint) || !/\.(?:m?js|cjs)$/i.test(options.entryPoint)) {
    throw new WorkbenchError('local_unconfigured')
  }
  const entry = await stat(options.entryPoint).catch(() => undefined)
  if (!entry?.isFile()) throw new WorkbenchError('local_unconfigured')
  const workspace = path.join(options.dataDirectory, 'workspace')
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close((error) => {
        if (error || typeof address !== 'object' || address === null)
          reject(new WorkbenchError('local_start_failed'))
        else resolve(address.port)
      })
    })
  })
  signal.throwIfAborted()

  const communicationToken = randomBytes(32).toString('base64url')
  const child = spawn(
    process.execPath,
    [
      options.entryPoint,
      '--profile',
      PROFILE,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--no-supervisor',
    ],
    {
      cwd: workspace,
      env: childEnvironment(options, workspace, communicationToken),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  )
  const finished = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<string>()
  let stopTask: Promise<void> | undefined
  const timer = setTimeout(() => {
    ready.reject(new WorkbenchError('local_start_failed'))
    void stop().catch(() => undefined)
  }, STARTUP_TIMEOUT_MS)
  timer.unref()
  void ready.promise.catch(() => undefined)
  const onFinished = () => {
    ready.reject(new WorkbenchError('local_start_failed'))
    finished.resolve()
    clearTimeout(timer)
  }
  child.once('exit', onFinished)
  child.on('error', () => {
    if (!child.pid) onFinished()
  })
  child.on('message', (message: unknown) => {
    if (!record(message) || message.type !== 'coworker:ready' || message.profile !== PROFILE) return
    if (message.port !== port) return
    const expected = `http://127.0.0.1:${port}`
    if (message.url !== expected) return
    clearTimeout(timer)
    ready.resolve(expected)
  })
  function stop(): Promise<void> {
    stopTask ??= (async () => {
      clearTimeout(timer)
      ready.reject(new WorkbenchError('local_start_failed'))
      const kill = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS)
      kill.unref()
      try {
        if (child.exitCode === null && child.signalCode === null && child.pid) sendShutdown(child)
        await finished.promise
      } finally {
        clearTimeout(kill)
      }
    })()
    return stopTask
  }
  return { origin: ready.promise, done: finished.promise, communicationToken, workspace, stop }
}
