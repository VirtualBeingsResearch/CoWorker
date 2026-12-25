import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RelayCredentials } from '../src/host/relaySettings.js'
import { apply } from '../src/index.js'
import { IM_ENDPOINT, IM_ROUTE } from '../src/wire.js'

type PluginContext = Parameters<typeof apply>[0]
type PluginRoute = Parameters<PluginContext['connection']['fetch']['register']>[0]
type StoredCredential = NonNullable<Awaited<ReturnType<RelayCredentials['readRecord']>>>

export type PluginRpcResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }

export interface PluginHarness {
  /** Absolute profile directory handed to the plugin; also hashed into credential keys. */
  readonly profile: string
  readonly profileId: string
  /** Every DSH credential record the plugin wrote. */
  readonly records: Map<string, StoredCredential>
  /** RPC methods routed through the registered Fetch route. */
  call(method: string, payload?: Record<string, unknown>): Promise<PluginRpcResult>
  dispose(): Promise<void>
}

export function okValue<T>(result: PluginRpcResult): T {
  if (!result.ok) throw new Error(`unexpected RPC failure: ${result.error.code}`)
  return result.value as T
}

export function errorCode(result: PluginRpcResult): string {
  if (result.ok) throw new Error('unexpected RPC success')
  return result.error.code
}

export const relayCredentialKey = (profileId: string, nodeId: string) =>
  `coworker-im/relay-${profileId}-${nodeId}`

/**
 * Start the real Coworker IM DSH plugin against an in-memory credentials store
 * and an isolated profile directory, then drive it through the registered
 * Fetch route exactly as the DSH web client does.
 */
export async function startPlugin(): Promise<PluginHarness> {
  const profile = await mkdtemp(join(tmpdir(), 'dsh-plugin-test-'))
  const profileId = createHash('sha256').update(profile).digest('hex')
  const records = new Map<string, StoredCredential>()
  const credentials: RelayCredentials = {
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
  const routes = new Map<string, PluginRoute>()
  const disposers: Array<() => Promise<void>> = []
  const register: PluginContext['connection']['fetch']['register'] = (route) => {
    routes.set(route.path, route)
    return async () => {
      routes.delete(route.path)
    }
  }
  const context: PluginContext = {
    credentials,
    profileContext: { dir: profile },
    connection: {
      // The shared Fetch route admits authenticated DSH owner sessions.
      admit: () => ({ peer: { id: 'browser', principal: { kind: 'owner' } } }),
      fetch: { register },
    },
    effect: (setup) => {
      disposers.push(setup())
    },
  }
  apply(context)
  return {
    profile,
    profileId,
    records,
    async call(method, payload = {}) {
      const route = routes.get(IM_ROUTE)
      if (!route) throw new Error('IM fetch route is not registered')
      const response = await route.fetch(
        new Request(`http://127.0.0.1${IM_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'test-rpc',
            method: IM_ENDPOINT,
            payload: { method, payload },
          }),
        }),
      )
      if (response.status !== 200) throw new Error(`IM fetch route failed (${response.status})`)
      const envelope = (await response.json()) as { result: PluginRpcResult }
      return envelope.result
    },
    async dispose() {
      for (const disposer of disposers.splice(0).reverse()) await disposer()
      await rm(profile, { recursive: true, force: true })
    },
  }
}
