import { describe, expect, it, vi } from 'vitest'
import {
  CompositeCommunicateRouter,
  createMainCommunicateAdapter,
  type CommunicateDestinationRoute,
  type CommunicateDispatchRequest,
} from '../src/index.js'

function makeRoute(
  overrides: Partial<CommunicateDestinationRoute> = {},
): CommunicateDestinationRoute {
  return {
    id: 'im',
    matches: (participantId) => participantId.startsWith('peer:'),
    send: async () => 'delivered',
    listConnections: () => [],
    ...overrides,
  }
}

function makeRequest(participantId: string): CommunicateDispatchRequest {
  return { participant_id: participantId, message: 'hello' }
}

function makeRouter(
  route: CommunicateDestinationRoute | null,
  gate?: (route: CommunicateDestinationRoute, request: CommunicateDispatchRequest) => void,
) {
  const router = new CompositeCommunicateRouter()
  if (route) router.registerDestination(route)
  router.setPolicyGate(gate ?? null)
  return router
}

function makeAdapter(
  route: CommunicateDestinationRoute | null,
  hooks: {
    onDelivered?: (participantId: string) => void
    fallbackSend?: (request: CommunicateDispatchRequest) => Promise<string>
  } = {},
) {
  return createMainCommunicateAdapter({
    fallback: {
      send: hooks.fallbackSend ?? (async () => 'fallback'),
      listConnections: () => [],
    },
    getRegistry: () => null,
    getBubbles: () => null,
    getDestinationRouter: route ? () => makeRouter(route) : () => null,
    onDelivered: hooks.onDelivered,
  })
}

describe('destination route policy gate', () => {
  it('blocks a denied send before the route runs and surfaces the denial', async () => {
    const send = vi.fn(async () => 'should not deliver')
    const router = makeRouter(makeRoute({ send }), () => {
      throw new Error('policy denied')
    })

    await expect(router.send('main', makeRequest('peer:x:1'))).rejects.toThrow('policy denied')
    expect(send).not.toHaveBeenCalled()
  })

  it('lets an allowed send reach the route', async () => {
    const send = vi.fn(async () => 'delivered')
    const router = makeRouter(makeRoute({ send }), () => {})

    await expect(router.send('main', makeRequest('peer:x:1'))).resolves.toBe('delivered')
    expect(send).toHaveBeenCalledOnce()
  })

  it('skips the gate when no route matches (fallback owns policy)', async () => {
    const gate = vi.fn()
    const router = makeRouter(null, gate)

    await expect(router.send('main', makeRequest('telegram:12345'))).resolves.toBeNull()
    expect(gate).not.toHaveBeenCalled()
  })

  it('runs the gate with the matched route so the host can key on its channel', async () => {
    const route = makeRoute({ channel: 'im' })
    const gate = vi.fn()
    const router = makeRouter(route, gate)

    await router.send('main', makeRequest('peer:x:1'))
    expect(gate).toHaveBeenCalledWith(
      route,
      expect.objectContaining({ participant_id: 'peer:x:1' }),
    )
  })
})

describe('main adapter onDelivered hook', () => {
  it('fires after a successful routed delivery with the addressed participant', async () => {
    const onDelivered = vi.fn()
    const adapter = makeAdapter(makeRoute(), { onDelivered })

    await adapter.send(makeRequest('peer:x:default'))
    expect(onDelivered).toHaveBeenCalledOnce()
    expect(onDelivered).toHaveBeenCalledWith('peer:x:default')
  })

  it('does not fire when the route fails to deliver', async () => {
    const onDelivered = vi.fn()
    const adapter = makeAdapter(
      makeRoute({
        send: async () => {
          throw new Error('down')
        },
      }),
      { onDelivered },
    )

    await expect(adapter.send(makeRequest('peer:x:default'))).rejects.toThrow('down')
    expect(onDelivered).not.toHaveBeenCalled()
  })

  it('leaves fallback bookkeeping to the fallback (hook stays silent)', async () => {
    const onDelivered = vi.fn()
    const fallbackSend = vi.fn(async () => 'fallback')
    const adapter = makeAdapter(null, { onDelivered, fallbackSend })

    await adapter.send(makeRequest('telegram:12345'))
    expect(fallbackSend).toHaveBeenCalledOnce()
    expect(onDelivered).not.toHaveBeenCalled()
  })
})
