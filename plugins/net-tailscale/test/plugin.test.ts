import { describe, expect, it } from 'vitest'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT } from '@coworker/server-contracts'
import { createNetTailscalePlugin, NET_TAILSCALE_PLUGIN_ID } from '../src/index.js'

interface ResolvedContribution {
  id: string
  resolve: () => Promise<unknown[]> | unknown[]
}

async function contributionsOf(host: CoworkerPluginHost) {
  const out: Array<{ id: string; candidates: unknown[] }> = []
  for (const entry of host.extensionPoints.listEntries(
    NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  )) {
    const contribution = entry.contribution as ResolvedContribution
    out.push({ id: contribution.id, candidates: await contribution.resolve() })
  }
  return out
}

/** Defines the endpoint-candidates extension point the way the server provider does. */
function defineEndpointCandidatesPoint(host: CoworkerPluginHost) {
  host.extensionPoints.define('test:server-provider', NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT, {
    requireKey: true,
  })
}

describe('builtin:net-tailscale endpoint discovery', () => {
  it('publishes every detected candidate on the extension point and stops after disable', async () => {
    const detected = [
      { kind: 'tailscale' as const, label: 'host-a', url: 'https://host-a.ts.net' },
      { kind: 'tailscale' as const, label: 'host-b', url: 'https://host-b.ts.net' },
    ]
    const host = new CoworkerPluginHost({
      dataDir: '/tmp/coworker-tailscale-test',
      workspaceRoot: '/tmp/coworker-tailscale-test',
    })
    defineEndpointCandidatesPoint(host)
    host.register(createNetTailscalePlugin({ detectCandidates: async () => detected }))
    await host.start()

    const active = await contributionsOf(host)
    expect(active).toHaveLength(1)
    expect(active[0]!.id).toBe(NET_TAILSCALE_PLUGIN_ID)
    expect(active[0]!.candidates).toEqual([
      { kind: 'tailscale', label: 'host-a', url: 'https://host-a.ts.net' },
      { kind: 'tailscale', label: 'host-b', url: 'https://host-b.ts.net' },
    ])

    await host.disable(NET_TAILSCALE_PLUGIN_ID)
    expect(await contributionsOf(host)).toEqual([])
    await host.shutdown()
  })

  it('keeps publishing an empty list when discovery finds nothing or fails', async () => {
    const host = new CoworkerPluginHost({
      dataDir: '/tmp/coworker-tailscale-test',
      workspaceRoot: '/tmp/coworker-tailscale-test',
    })
    defineEndpointCandidatesPoint(host)
    host.register(
      createNetTailscalePlugin({
        detectCandidates: async () => {
          throw new Error('tailscale unavailable')
        },
      }),
    )
    await host.start()
    const active = await contributionsOf(host)
    expect(active).toHaveLength(1)
    expect(active[0]!.candidates).toEqual([])
    await host.shutdown()
  })
})
