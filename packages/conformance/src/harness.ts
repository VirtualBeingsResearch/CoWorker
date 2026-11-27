import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type ConformanceTarget = 'ts'

export interface ConformanceServerHandle {
  target: ConformanceTarget
  baseUrl: string
  dataDir: string
  stop: () => Promise<void>
}

async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        reject(new Error('Failed to allocate ephemeral port'))
        return
      }
      const { port } = addr
      srv.close(() => resolve(port))
    })
  })
}

async function waitForReady(
  baseUrl: string,
  proc: ChildProcess,
  stderrChunks: string[],
): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Conformance target exited early (code=${proc.exitCode}):\n${stderrChunks.join('')}`,
      )
    }
    try {
      const res = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(1000) })
      if (res.status === 200) return
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for ${baseUrl}/status:\n${stderrChunks.join('')}`)
}

export async function startConformanceServer(
  options: {
    target?: ConformanceTarget
    communicationToken?: string
  } = {},
): Promise<ConformanceServerHandle> {
  const target: ConformanceTarget = options.target ?? 'ts'
  const port = await allocatePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const dataDir = mkdtempSync(path.join(os.tmpdir(), `coworker-conf-${target}-`))
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COWORKER_IGNORE_DOTENV: '1',
    COWORKER_DATA_DIR: dataDir,
    COWORKER_PROFILE: 'desktop',
    COWORKER_ENABLE_MOCK_PROVIDER: '1',
    API__HOST: '127.0.0.1',
    API__PORT: String(port),
    API__COMMUNICATION_TOKEN: options.communicationToken ?? '',
  }

  const cliDist = path.join(repoRoot, 'packages', 'server', 'dist', 'cli.js')
  const proc = spawn(
    process.execPath,
    [cliDist, '--profile', 'desktop', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )

  const stderrChunks: string[] = []
  proc.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')))

  try {
    await waitForReady(baseUrl, proc, stderrChunks)
  } catch (err) {
    proc.kill()
    rmSync(dataDir, { recursive: true, force: true })
    throw err
  }

  return {
    target,
    baseUrl,
    dataDir,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill()
        await new Promise((r) => setTimeout(r, 200))
      }
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}
