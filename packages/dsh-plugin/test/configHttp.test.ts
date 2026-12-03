import { describe, expect, it } from 'vitest'
import {
  configForRpc,
  isPrivateOrLoopbackHost,
  normalizeConfig,
  validateBaseUrl,
} from '../src/host/config.js'
import { DirectTransport } from '../src/host/transport/direct.js'

function configFor(baseUrl: string, developmentMode = false): Record<string, unknown> {
  return {
    coworkers: [
      {
        id: 'remote',
        displayName: 'Remote',
        mode: 'direct',
        baseUrl,
        developmentMode,
      },
    ],
  }
}

function normalized(baseUrl: string, developmentMode = false): boolean {
  return normalizeConfig(configFor(baseUrl, developmentMode)).coworkers.length === 1
}

describe('HTTP remote teammate addresses', () => {
  it('accepts loopback and private LAN plaintext HTTP without an opt-in', () => {
    for (const url of [
      'http://127.0.0.1:8000',
      'http://localhost:8000',
      'http://192.168.1.10:8000',
      'http://10.2.3.4:8000',
      'http://172.16.5.5:8000',
      'http://172.31.255.254:8000',
      'http://coworker.local:8000',
    ]) {
      expect(normalized(url), url).toBe(true)
      expect(() => new DirectTransport({ baseUrl: url, token: 'token' }), url).not.toThrow()
    }
  })

  it('accepts a per-teammate developmentMode opt-in for a plain HTTP hostname', () => {
    expect(normalized('http://coworker.internal:8000', true)).toBe(true)
    const config = normalizeConfig(configFor('http://coworker.internal:8000', true))
    expect(config.coworkers[0]?.developmentMode).toBe(true)
    expect(
      () =>
        new DirectTransport({
          baseUrl: 'http://coworker.internal:8000',
          token: 'token',
          developmentMode: true,
        }),
    ).not.toThrow()
  })

  it('rejects public plaintext HTTP unless that teammate opts in', () => {
    expect(normalized('http://example.com')).toBe(false)
    expect(normalized('http://example.com', true)).toBe(true)
    expect(validateBaseUrl('http://example.com', false)).toBe('plaintext_remote_forbidden')
    expect(validateBaseUrl('http://example.com', true)).toBeNull()
    expect(() => new DirectTransport({ baseUrl: 'http://example.com', token: 'token' })).toThrow()
    expect(
      () =>
        new DirectTransport({
          baseUrl: 'http://example.com',
          token: 'token',
          developmentMode: true,
        }),
    ).not.toThrow()
  })

  it('normalizes proactive routing and local ports without leaking defaults', () => {
    const legacy = normalizeConfig({
      coworkers: [
        { id: 'local', mode: 'local', localPort: 18_760 },
        { id: 'invalid-port', mode: 'local', localPort: 80 },
      ],
      proactiveBridge: { mode: 'followup', sessionId: 'fixed-session' },
    })
    expect(legacy.proactiveBridge).toMatchObject({
      mode: 'followup',
      targetMode: 'fixed',
      sessionId: 'fixed-session',
    })
    expect(legacy.coworkers[0]?.localPort).toBe(18_760)
    expect(legacy.coworkers[1]?.localPort).toBeUndefined()

    const newcomer = normalizeConfig({
      proactiveBridge: { mode: 'followup', targetMode: 'new' },
    })
    expect(newcomer.proactiveBridge.targetMode).toBe('new')
    expect(normalizeConfig({}).proactiveBridge.targetMode).toBe('coworker')

    const rpc = configForRpc(legacy) as {
      coworkers: Array<Record<string, unknown>>
      proactiveBridge: Record<string, unknown>
    }
    expect(rpc.coworkers[0]?.['localPort']).toBe(18_760)
    expect(rpc.proactiveBridge['targetMode']).toBe('fixed')
  })

  it('normalizes and preserves a local DSH model override', () => {
    const config = normalizeConfig({
      coworkers: [
        { id: 'local-model', mode: 'local', localModel: ' opencode-go/glm-5.3 ' },
        { id: 'local-default', mode: 'local', localModel: 'dsh-default' },
        { id: 'local-empty', mode: 'local', localModel: '   ' },
        { id: 'local-snake', mode: 'local', local_model: 'deepseek/deepseek-v4' },
        {
          id: 'remote-model',
          mode: 'direct',
          baseUrl: 'http://127.0.0.1:8000',
          localModel: 'deepseek/deepseek-v4',
        },
      ],
    })
    const byId = new Map(config.coworkers.map((coworker) => [coworker.id, coworker]))
    expect(byId.get('local-model')?.localModel).toBe('opencode-go/glm-5.3')
    expect(byId.get('local-default')?.localModel).toBe('dsh-default')
    expect(byId.get('local-empty')?.localModel).toBeUndefined()
    expect(byId.get('local-snake')?.localModel).toBe('deepseek/deepseek-v4')
    // A remote teammate has no local child, so its model is not persisted.
    expect(byId.get('remote-model')?.localModel).toBeUndefined()

    const rpc = configForRpc(config) as {
      coworkers: Array<Record<string, unknown>>
    }
    const rpcById = new Map(rpc.coworkers.map((coworker) => [coworker['id'], coworker]))
    expect(rpcById.get('local-model')?.['localModel']).toBe('opencode-go/glm-5.3')
    expect(rpcById.get('local-default')?.['localModel']).toBe('dsh-default')
    expect(rpcById.get('local-empty')?.['localModel']).toBeUndefined()
    expect(rpcById.get('local-snake')?.['localModel']).toBe('deepseek/deepseek-v4')
    expect(rpcById.get('remote-model')?.['localModel']).toBeUndefined()
  })

  it.each([
    ['10.0.0.1', true],
    ['10.255.255.255', true],
    ['172.15.0.1', false],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['172.32.0.1', false],
    ['192.168.0.1', true],
    ['192.169.0.1', false],
    ['127.0.0.1', true],
    ['::1', true],
    ['[::1]', true],
    ['fd00::1', true],
    ['fe80::1', true],
    ['printer.local', true],
    ['example.com', false],
    ['8.8.8.8', false],
  ] as const)('classifies %s as private/loopback=%s', (host, expected) => {
    expect(isPrivateOrLoopbackHost(host)).toBe(expected)
  })
})
