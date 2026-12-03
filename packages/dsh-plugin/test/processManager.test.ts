import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
): LocalCoworkerHandleLike & { emit(event: { type: string }): void } {
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>()
  let exitResolve: (code: number | null) => void = () => {}
  const exit = new Promise<number | null>((resolve) => {
    exitResolve = resolve
  })
  return {
    url: 'http://127.0.0.1:45678',
    port: 45678,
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
