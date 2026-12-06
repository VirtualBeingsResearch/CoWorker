import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HumanImIdentityStore } from '../src/host/im/identity.js'
import type { DshContext } from '../src/host/dsh/types.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function context(records = new Map<string, unknown>()): DshContext {
  const services: Record<string, unknown> = {
    credentials: {
      readRecord: async (key: string) => records.get(key),
      modifyRecord: async (key: string, mutate: (value: unknown) => Promise<unknown>) => {
        const next = await mutate(records.get(key))
        if (next === undefined) records.delete(key)
        else records.set(key, next)
        return next
      },
      deleteRecord: async (key: string) => records.delete(key),
    },
  }
  return {
    get: <T = unknown>(name: string): T | undefined => services[name] as T | undefined,
    effect: () => () => {},
    inject: () => () => {},
    on: () => () => {},
  } as unknown as DshContext
}
function home(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'human-im-id-'))
  roots.push(root)
  return root
}
describe('HumanImNode identity', () => {
  it('creates a persisted equal-node Ed25519/X25519 identity with no Coworker id', async () => {
    const records = new Map<string, unknown>()
    const root = home()
    const store = new HumanImIdentityStore({
      ctx: context(records),
      dshHome: root,
      now: () => new Date('2026-04-01T00:00:00Z'),
    })
    const info = await store.initialize()
    expect(info.node_id).toMatch(/^im_[A-Za-z0-9_-]{12}$/)
    expect(info.public_key).toBeTruthy()
    expect(info.enc_public_key).toBeTruthy()
    expect(info.capabilities).toEqual({ participant: true, relay: false, host: false })
    expect(info.created_at).toBe('2026-04-01T00:00:00.000Z')
    expect(info.storage_backend).toBe('dsh_credentials')
    expect(JSON.stringify(info)).not.toMatch(/private_key|enc_private_key/i)
    expect(JSON.stringify([...records.values()])).not.toContain('coworker-id:v1:')
    const restarted = new HumanImIdentityStore({ ctx: context(records), dshHome: root })
    await restarted.initialize()
    expect(restarted.getIdentity().node_id).toBe(info.node_id)
    const bundle = await restarted.exportEncrypted('correct horse battery staple')
    expect(bundle.bundle).toMatch(/^im-id:v1:/)
    expect(bundle.node_id).toBe(info.node_id)
    expect(
      readFileSync(path.join(root, 'coworker', 'human-im', 'public.json'), 'utf8'),
    ).not.toMatch(/private_key|enc_private_key/i)
  })
})
