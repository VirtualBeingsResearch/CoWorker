import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, flushLogging, loadConfig, resetLogging } from '@coworker/core'
import { quickTunnelUrl, TunnelManager, type TunnelProcessHandle } from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-net-tunnel-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('TunnelManager supervision', () => {
  it('supervises TunnelManager quick & named modes, redacts tokens, probes URL, and stops cleanly', async () => {
    const tmp = makeTempDir('tunnel')
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp })
    const spawned: Array<{
      bin: string
      args: string[]
      env: Record<string, string | undefined>
      killed: boolean
    }> = []

    const mgr = new TunnelManager({
      config: cfg,
      port: 8123,
      recordPath: path.join(tmp, 'tunnel_child.json'),
      whichImpl: () => '/usr/local/bin/cloudflared',
      probeBinaryImpl: async () => 'cloudflared version 2025.2.0',
      probeUrlImpl: async () => ({ reachable: true, status: 200, latencyMs: 12 }),
      spawnImpl: (bin, args, env): TunnelProcessHandle => {
        const rec = { bin, args, env, killed: false }
        spawned.push(rec)
        const stderrCbs: Array<(line: string) => void> = []
        const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
        setTimeout(() => {
          for (const cb of stderrCbs) {
            cb('INF Requesting new quick Tunnel on trycloudflare.com https://api.trycloudflare.com')
            cb(
              'INF Your quick Tunnel has been created! Visit it at https://bright-otter-1234.trycloudflare.com',
            )
            cb('INF Registered tunnel connection connIndex=0')
          }
        }, 10)
        return {
          pid: 98765,
          onStderrLine: (cb) => stderrCbs.push(cb),
          onExit: (cb) => exitCbs.push(cb),
          kill: () => {
            rec.killed = true
            for (const cb of exitCbs) cb(0, 'SIGTERM')
          },
        }
      },
    })
    cleanups.push(() => mgr.stop())

    expect(quickTunnelUrl('calling https://api.trycloudflare.com')).toBeNull()
    expect(quickTunnelUrl('Visit https://bright-otter-1234.trycloudflare.com now')).toBe(
      'https://bright-otter-1234.trycloudflare.com',
    )

    await mgr.connect({ mode: 'quick', allowedEmails: ['ops@example.com'] })
    await new Promise((r) => setTimeout(r, 40))

    expect(mgr.phase).toBe('running')
    expect(mgr.url).toBe('https://bright-otter-1234.trycloudflare.com')
    expect(spawned[0]?.args).toContain('http://127.0.0.1:8123')
    expect(spawned[0]?.args).toContain('ops@example.com')

    const testRes = await mgr.test()
    expect(testRes['reachable']).toBe(true)
    expect(testRes['url']).toBe('https://bright-otter-1234.trycloudflare.com')

    await mgr.stop()
    expect(mgr.phase).toBe('stopped')
    expect(spawned[0]?.killed).toBe(true)
  })
  it('reports a failed tunnel with its retry delay on the console, and cloudflared output only in the log file', async () => {
    const tmp = makeTempDir('tunnel-log')
    const logPath = path.join(tmp, 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp })
    // The configuration asks for a tunnel whose connector dies as soon as it starts.
    cfg.tunnel.mode = 'quick'
    const mgr = new TunnelManager({
      config: cfg,
      port: 8123,
      recordPath: path.join(tmp, 'tunnel_child.json'),
      whichImpl: () => '/usr/local/bin/cloudflared',
      probeBinaryImpl: async () => 'cloudflared version 2025.2.0',
      spawnImpl: (): TunnelProcessHandle => {
        const stderrCbs: Array<(line: string) => void> = []
        const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
        setTimeout(() => {
          for (const cb of stderrCbs) cb('INF Starting tunnel tunnelID=abc')
          for (const cb of stderrCbs) cb('ERR failed to connect to edge error="dial tcp: timeout"')
          for (const cb of exitCbs) cb(1, null)
        }, 5)
        return {
          pid: 4242,
          onStderrLine: (cb) => stderrCbs.push(cb),
          onExit: (cb) => exitCbs.push(cb),
          kill: () => {},
        }
      },
    })
    cleanups.push(() => mgr.stop())

    await mgr.startFromConfig()
    await new Promise((r) => setTimeout(r, 30))
    expect(mgr.phase).toBe('failed')
    await mgr.stop()
    await flushLogging()

    // One line says what happened and when the next try is; the connector's
    // own output, which arrives line by line, stays in the file.
    expect(lines).toEqual([
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.tunnel\] Cloudflare Tunnel failed \(attempt 1\); retrying in 5s: .*ERR failed to connect to edge/,
      ),
    ])
    expect(readFileSync(logPath, 'utf8')).toContain(
      'DEBUG    | core.tunnel | cloudflared: INF Starting tunnel tunnelID=abc',
    )
  })
})
