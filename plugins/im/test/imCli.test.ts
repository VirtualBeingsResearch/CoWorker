import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runImCliCommand } from '../src/index.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('plugin-owned IM CLI commands', () => {
  it('inspects pairing codes and reports invalid input as exit code 1', async () => {
    const out: string[] = []
    const err: string[] = []
    const code = await runImCliCommand(['inspect', 'not-a-valid-code'], {
      dataDir: os.tmpdir(),
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    })
    expect(code).toBe(1)
    expect(err).toEqual([])
    const parsed = JSON.parse(out.join('')) as { valid: boolean; error?: string }
    expect(parsed.valid).toBe(false)
    expect(parsed.error).toBeTruthy()
  })

  it('prints node status and doctor diagnostics from the IM runtime', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-im-cli-'))
    dirs.push(dir)
    const statusOut: string[] = []
    const statusCode = await runImCliCommand(['im', 'status'], {
      dataDir: dir,
      endpoints: ['http://127.0.0.1:8000'],
      stdout: (text) => statusOut.push(text),
    })
    expect(statusCode).toBe(0)
    const status = JSON.parse(statusOut.join('')) as {
      node?: { node_id?: string }
      peer_count?: number
    }
    expect(status.node?.node_id).toBeTruthy()
    expect(status.peer_count).toBe(0)

    const doctorOut: string[] = []
    const doctorCode = await runImCliCommand(['doctor'], {
      dataDir: dir,
      endpoints: ['http://127.0.0.1:8000'],
      stdout: (text) => doctorOut.push(text),
    })
    expect(doctorCode).toBe(0)
    const doctor = JSON.parse(doctorOut.join('')) as {
      node?: { node_id?: string }
      peers?: unknown[]
    }
    expect(doctor.node?.node_id).toBe(status.node?.node_id)
    expect(doctor.peers).toEqual([])
  })

  it('returns usage exit code 2 for unknown subcommands', async () => {
    const err: string[] = []
    const code = await runImCliCommand(['nope'], {
      dataDir: os.tmpdir(),
      stdout: () => undefined,
      stderr: (text) => err.push(text),
    })
    expect(code).toBe(2)
    expect(err.join('')).toContain('Usage: coworker im')
  })
})
