import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LocalCoworkerManager,
  resolveLocalEntryPoint,
  type LocalCoworkerHandleLike,
  type LocalLauncherOptions,
} from '../src/host/local/processManager.js'
import type { LlmAdapter } from '../src/host/local/llmBridge.js'
import type { DshStreamChunk } from '../src/host/dsh/types.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function mockLlm(): LlmAdapter {
  return {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ provider: 'mock', id: 'chat', name: 'Chat' }],
    async *stream(): AsyncIterable<DshStreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function fakeHandle(
  onStop: () => void,
  port = 45_678,
): LocalCoworkerHandleLike & { emit(event: { type: string }): void } {
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>()
  let exitResolve: (code: number | null) => void = () => {}
  const exit = new Promise<number | null>((resolve) => {
    exitResolve = resolve
  })
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    communicationToken: 'token-from-child',
    pid: 4242,
    stop: async () => {
      onStop()
      exitResolve(0)
    },
    waitUntilExit: () => exit,
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit: (event) => {
      for (const listener of listeners) listener(event)
    },
  }
}

function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen(port, '127.0.0.1')
  })
}

async function freePort(start = 18_760): Promise<number> {
  for (let port = start; port < start + 500; port += 1) {
    if (await portAvailable(port)) return port
  }
  throw new Error('no free test port')
}

describe('local Coworker entry point discovery', () => {
  it('finds the packaged sibling CLI first', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-entry-sibling-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const dist = path.join(root, 'dist-pkg', 'dist')
    mkdirSync(dist, { recursive: true })
    const index = path.join(dist, 'index.js')
    const cli = path.join(dist, 'coworker-cli.js')
    writeFileSync(index, '')
    writeFileSync(cli, '')
    expect(resolveLocalEntryPoint(pathToFileURL(index).href)).toBe(cli)
  })

  it('finds dist/coworker-cli.js from a source tree without @coworker/server', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-entry-source-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const sourceDir = path.join(root, 'src', 'host', 'local')
    mkdirSync(sourceDir, { recursive: true })
    const source = path.join(sourceDir, 'processManager.ts')
    const cli = path.join(root, 'dist', 'coworker-cli.js')
    mkdirSync(path.dirname(cli), { recursive: true })
    writeFileSync(source, '')
    writeFileSync(cli, '')
    expect(resolveLocalEntryPoint(pathToFileURL(source).href)).toBe(cli)
  })
})

describe('local Coworker manager', () => {
  it('starts the DSH LLM bridge, forwards it to the child, and stops both', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-manager-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const captured: LocalLauncherOptions[] = []
    const stop = vi.fn()
    const handle = fakeHandle(stop)
    const manager = new LocalCoworkerManager({
      dshHome: root,
      instanceId: 'alpha',
      dataDir: path.join(root, 'alpha'),
      llm: mockLlm(),
      launcher: async (options) => {
        captured.push(options)
        return handle
      },
      startupTimeoutMs: 1_000,
    })
    cleanups.push(async () => {
      await manager.stop()
    })
    const diagnosis = await manager.start()
    expect(diagnosis.state).toBe('running')
    expect(diagnosis.url).toBe('http://127.0.0.1:45678')
    expect(diagnosis.llmBridge.state).toBe('running')
    expect(captured).toHaveLength(1)
    expect(captured[0]?.upstreamLlm?.model).toBe('dsh-default')
    expect(captured[0]?.upstreamLlm?.providerName).toBe('dsh-bridge')
    expect(captured[0]?.upstreamLlm?.url).toContain('127.0.0.1')
    expect(captured[0]?.upstreamLlm?.token.length).toBeGreaterThan(20)
    expect(captured[0]?.adminToken).toBeTruthy()
    expect(manager.communicationToken).toBe('token-from-child')

    handle.emit({ type: 'coworker:restart' })
    expect(manager.diagnose().logs.some((line) => line.includes('coworker:restart'))).toBe(true)

    await manager.stop()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(manager.state).toBe('stopped')
    expect(manager.diagnose().llmBridge.state).toBe('disabled')
  })

  it('reuses the persisted local port across restarts and accepts an explicit override', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-manager-port-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const dataDir = path.join(root, 'stable')
    mkdirSync(dataDir, { recursive: true })
    const remembered = await freePort()
    writeFileSync(path.join(dataDir, '.local-port'), String(remembered))

    const captured: LocalLauncherOptions[] = []
    const makeManager = (port?: number): LocalCoworkerManager =>
      new LocalCoworkerManager({
        dshHome: root,
        instanceId: 'stable',
        dataDir,
        ...(port !== undefined ? { port } : {}),
        launcher: async (options) => {
          captured.push(options)
          return fakeHandle(() => {}, options.port ?? remembered)
        },
        startupTimeoutMs: 1_000,
      })

    const first = makeManager()
    cleanups.push(async () => {
      await first.stop()
    })
    await first.start()
    expect(captured[0]?.port).toBe(remembered)
    expect(readFileSync(path.join(dataDir, '.local-port'), 'utf8')).toBe(String(remembered))
    await first.stop()

    const second = makeManager()
    cleanups.push(async () => {
      await second.stop()
    })
    await second.start()
    expect(captured[1]?.port).toBe(remembered)
    await second.stop()

    const explicit = await freePort(remembered + 1)
    const third = makeManager(explicit)
    cleanups.push(async () => {
      await third.stop()
    })
    await third.start()
    expect(captured[2]?.port).toBe(explicit)
    expect(readFileSync(path.join(dataDir, '.local-port'), 'utf8')).toBe(String(explicit))
  })

  it('passes the configured DSH model into upstreamLlm and updates it for later launches', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-manager-model-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const captured: LocalLauncherOptions[] = []
    const manager = new LocalCoworkerManager({
      dshHome: root,
      instanceId: 'model',
      dataDir: path.join(root, 'model'),
      llm: mockLlm(),
      model: 'opencode-go/glm-5.3',
      launcher: async (options) => {
        captured.push(options)
        return fakeHandle(() => {})
      },
      startupTimeoutMs: 1_000,
    })
    cleanups.push(async () => {
      await manager.stop()
    })
    await manager.start()
    expect(captured[0]?.upstreamLlm?.model).toBe('opencode-go/glm-5.3')
    expect(captured[0]?.upstreamLlm?.providerName).toBe('dsh-bridge')
    expect(manager.diagnose().llmBridge.model).toBe('opencode-go/glm-5.3')

    await manager.stop()
    manager.setModel('deepseek/deepseek-v4')
    await manager.start()
    expect(captured[1]?.upstreamLlm?.model).toBe('deepseek/deepseek-v4')
    expect(manager.diagnose().llmBridge.model).toBe('deepseek/deepseek-v4')
    await manager.stop()
  })

  it('reports a child exit as an error when auto-restart is off', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-manager-exit-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const handle = fakeHandle(() => {})
    const manager = new LocalCoworkerManager({
      dshHome: root,
      instanceId: 'beta',
      dataDir: path.join(root, 'beta'),
      llm: mockLlm(),
      autoRestart: false,
      launcher: async () => handle,
      startupTimeoutMs: 1_000,
    })
    cleanups.push(async () => {
      await manager.stop()
    })
    await manager.start()
    await handle.stop()
    await vi.waitFor(() => {
      expect(manager.state).toBe('error')
    })
    expect(manager.diagnose().lastError).toContain('exited')
  })
})
