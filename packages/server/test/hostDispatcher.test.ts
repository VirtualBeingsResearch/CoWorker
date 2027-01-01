import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage } from 'node:http'
import {
  PluginHostHttpDispatcher,
  PluginHostUpgradeDispatcher,
} from '../src/plugins/dispatchers/hostDispatcher.js'

function upgradeRequest(host: string, duplicate = false): IncomingMessage {
  return {
    headers: { host },
    rawHeaders: duplicate ? ['host', host, 'Host', host] : ['host', host],
    url: '/socket.io/?EIO=4',
  } as unknown as IncomingMessage
}

describe('plugin host dispatchers', () => {
  it('dispatches only a single-level host under the registered suffix', async () => {
    const dispatcher = new PluginHostHttpDispatcher()
    const handler = vi.fn(() => new Response('hosted'))
    dispatcher.register('test:hosted', { hostSuffix: '.apps.example.com', handler })

    const response = await dispatcher.dispatch(new Request('https://demo.apps.example.com/page'))
    expect(await response?.text()).toBe('hosted')
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'demo.apps.example.com', subdomain: 'demo' }),
    )
    expect(
      await dispatcher.dispatch(new Request('https://nested.demo.apps.example.com/')),
    ).toBeNull()
    expect(await dispatcher.dispatch(new Request('https://apps.example.com/'))).toBeNull()
  })

  it('strips an optional host prefix and refuses reserved primary hosts', async () => {
    const dispatcher = new PluginHostHttpDispatcher()
    const handler = vi.fn(({ subdomain }: { subdomain: string }) => new Response(subdomain))
    dispatcher.register('test:hosted', {
      hostSuffix: '.example.com',
      subdomainPrefix: 'app-',
      handler,
    })

    expect(
      await (await dispatcher.dispatch(new Request('https://app-demo.example.com/')))?.text(),
    ).toBe('demo')
    expect(
      await dispatcher.dispatch(new Request('https://app-coworker.example.com/'), [
        'app-coworker.example.com',
      ]),
    ).toBeNull()
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed host matchers and duplicate routes, then unregisters cleanly', () => {
    const dispatcher = new PluginHostHttpDispatcher()
    const route = { hostSuffix: '.localhost', handler: () => null }
    const dispose = dispatcher.register('test:first', route)
    expect(() => dispatcher.register('test:second', route)).toThrow(/conflicts/u)
    expect(() =>
      dispatcher.register('test:invalid', { ...route, hostSuffix: 'localhost' }),
    ).toThrow(/Invalid host matcher/u)
    dispose()
    expect(dispatcher.size).toBe(0)
    expect(() => dispatcher.register('test:second', route)).not.toThrow()
  })

  it('matches upgrade routes by host, rejects duplicate Host headers, and respects reserved hosts', async () => {
    const dispatcher = new PluginHostUpgradeDispatcher()
    const handle = vi.fn(() => true)
    dispatcher.register('test:upgrade', { hostSuffix: '.localhost', handle })
    const socket = {} as never
    const head = Buffer.alloc(0)

    expect(dispatcher.hasHandler(upgradeRequest('demo.localhost'))).toBe(true)
    expect(dispatcher.hasHandler(upgradeRequest('demo.localhost', true))).toBe(false)
    expect(dispatcher.hasHandler(upgradeRequest('demo.localhost'), ['demo.localhost'])).toBe(false)
    expect(
      await dispatcher.dispatch(upgradeRequest('demo.localhost'), socket, head, ['localhost']),
    ).toBe(true)
    expect(handle).toHaveBeenCalledTimes(1)
  })
})
