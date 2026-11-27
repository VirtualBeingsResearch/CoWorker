import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ElectronUtilityProcessLike {
  on(event: 'message', listener: (message: unknown) => void): void
  on(event: 'exit', listener: (code: number) => void): void
  kill(): boolean
}

export interface ElectronUtilityProcessModule {
  fork(
    modulePath: string,
    args?: string[],
    options?: { env?: NodeJS.ProcessEnv; stdio?: 'inherit' | 'pipe' | 'ignore' },
  ): ElectronUtilityProcessLike
}

export interface RunningDesktopRuntime {
  url: string
  port: number
  profile: 'desktop'
  stop: () => void
}

/**
 * Clean Electron main-process helper that launches `@coworker/server` inside
 * an isolated `utilityProcess` on an ephemeral loopback port (`127.0.0.1:0`),
 * keeping all runtime writes strictly inside Electron's `userData` directory.
 */
export async function launchCoworkerInElectron(options: {
  utilityProcess: ElectronUtilityProcessModule
  userDataDir: string
  communicationToken?: string
  extraEnv?: Record<string, string>
  startupTimeoutMs?: number
}): Promise<RunningDesktopRuntime> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const cliEntry = path.join(here, 'cli.js')
  const timeoutMs = options.startupTimeoutMs ?? 15_000

  const child = options.utilityProcess.fork(
    cliEntry,
    ['--profile', 'desktop', '--host', '127.0.0.1', '--port', '0'],
    {
      env: {
        ...process.env,
        COWORKER_PROFILE: 'desktop',
        COWORKER_DATA_DIR: options.userDataDir,
        API__HOST: '127.0.0.1',
        API__PORT: '0',
        ...(options.communicationToken
          ? { API__COMMUNICATION_TOKEN: options.communicationToken }
          : {}),
        ...(options.extraEnv ?? {}),
      },
    },
  )

  return new Promise<RunningDesktopRuntime>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`Timed out waiting for CoWorker utilityProcess after ${timeoutMs}ms`))
    }, timeoutMs)

    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`CoWorker utilityProcess exited early with code ${code}`))
    })

    child.on('message', (msg) => {
      if (
        msg &&
        typeof msg === 'object' &&
        (msg as { type?: unknown }).type === 'coworker:ready'
      ) {
        clearTimeout(timer)
        const payload = msg as { url: string; port: number }
        resolve({
          url: payload.url,
          port: payload.port,
          profile: 'desktop',
          stop: () => {
            child.kill()
          },
        })
      }
    })
  })
}
