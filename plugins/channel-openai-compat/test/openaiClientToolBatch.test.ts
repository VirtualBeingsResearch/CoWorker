import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '@coworker/core'
import { trOpenAiCompat as tr } from '../src/i18n.js'
import { OpenAIChannel, createClientTool, prepareToolBatch } from '../src/index.js'

const CATALOG = new Map([
  ['get_weather', { name: 'get_weather' }],
  ['get_time', { name: 'get_time' }],
])

const clientCall = (conversationId: string, name: string, args: Record<string, unknown> = {}) => ({
  name: 'call_client_tool',
  arguments: {
    participant_id: 'openai:api',
    conversation_id: conversationId,
    name,
    arguments: args,
  },
})

describe('call_client_tool batch dispatch', () => {
  it('returns one HTTP turn carrying every client call of the same agent batch', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 2000 })
    const tool = createClientTool(channel, () => new Set(['read_file']))
    const turn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c1',
      userText: 'run both',
      catalog: CATALOG,
      stream: false,
    })
    const calls = [
      clientCall('c1', 'get_weather', { city: 'Guangzhou' }),
      clientCall('c1', 'get_time'),
    ]

    // What the agent loop does before executing a batch.
    prepareToolBatch({ get: (name) => (name === 'call_client_tool' ? tool : undefined) }, calls)
    const first = await tool.execute(calls[0]!.arguments, {})
    // The turn is held for the rest of the batch instead of finishing on the first call.
    expect(turn.inFlight).toBe(true)
    const second = await tool.execute(calls[1]!.arguments, {})
    expect(turn.inFlight).toBe(false)

    const completion = await turn.completion
    expect(completion.kind).toBe('tool_calls')
    expect(completion.toolCalls.map((c) => [c.name, c.arguments])).toEqual([
      ['get_weather', JSON.stringify({ city: 'Guangzhou' })],
      ['get_time', '{}'],
    ])
    expect(first).toContain('get_weather')
    expect(second).toContain('get_time')
  })

  it('keeps dispatching immediately when the caller never announces a batch', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 2000 })
    const tool = createClientTool(channel)
    const turn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c1',
      userText: 'run',
      catalog: CATALOG,
      stream: false,
    })

    await tool.execute(clientCall('c1', 'get_weather').arguments, {})
    expect(turn.inFlight).toBe(false)
    expect((await turn.completion).toolCalls).toHaveLength(1)
    // Without a batch the second call finds no live turn, as before.
    await expect(tool.execute(clientCall('c1', 'get_time').arguments, {})).rejects.toThrow(
      tr('tool_result.client_tool.no_waiter'),
    )
  })

  it('does not leave the turn hanging when part of a batch cannot be dispatched', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 2000 })
    const tool = createClientTool(channel, () => new Set(['read_file']))

    // An unknown client tool as the second call: the first call is still returned.
    const unknownTurn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c-unknown',
      userText: 'run',
      catalog: CATALOG,
      stream: false,
    })
    const withUnknown = [
      clientCall('c-unknown', 'get_weather'),
      clientCall('c-unknown', 'not_in_catalog'),
    ]
    tool.prepareBatch!(withUnknown)
    await tool.execute(withUnknown[0]!.arguments, {})
    expect(unknownTurn.inFlight).toBe(true)
    await expect(tool.execute(withUnknown[1]!.arguments, {})).rejects.toThrow(
      tr('tool_result.client_tool.unknown_name', { name: 'not_in_catalog' }),
    )
    expect(unknownTurn.inFlight).toBe(false)
    expect((await unknownTurn.completion).toolCalls.map((c) => c.name)).toEqual(['get_weather'])

    // A native tool name as the first call: the second call completes the batch.
    const withNative = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c-native',
      userText: 'run',
      catalog: CATALOG,
      stream: false,
    })
    const nativeCalls = [clientCall('c-native', 'read_file'), clientCall('c-native', 'get_time')]
    tool.prepareBatch!(nativeCalls)
    await expect(tool.execute(nativeCalls[0]!.arguments, {})).rejects.toThrow(
      tr('tool_result.client_tool.native_name', { name: 'read_file' }),
    )
    await tool.execute(nativeCalls[1]!.arguments, {})
    expect((await withNative.completion).toolCalls.map((c) => c.name)).toEqual(['get_time'])

    // When nothing in the batch is dispatchable the turn stays open for a reply.
    const allRejected = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c-rejected',
      userText: 'run',
      catalog: CATALOG,
      stream: false,
    })
    const rejectedCalls = [clientCall('c-rejected', 'read_file'), clientCall('c-rejected', 'nope')]
    tool.prepareBatch!(rejectedCalls)
    await expect(tool.execute(rejectedCalls[0]!.arguments, {})).rejects.toThrow()
    await expect(tool.execute(rejectedCalls[1]!.arguments, {})).rejects.toThrow()
    expect(allRejected.inFlight).toBe(true)
    expect(
      await channel.send({
        participant_id: 'openai:api',
        conversation_id: 'c-rejected',
        content: 'nothing to run',
        extra: { end_turn: true },
      }),
    ).toContain('c-rejected')
  })

  it('counts client calls per window and ignores other tools in the batch', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 2000 })
    const tool = createClientTool(channel)
    const open = (conversationId: string) =>
      channel.startUserTurn({
        participantId: 'openai:api',
        conversationId,
        userText: 'run',
        catalog: CATALOG,
        stream: false,
      })
    const first = await open('w1')
    const second = await open('w2')
    const third = await open('w3')
    const calls = [
      clientCall('w1', 'get_weather'),
      { name: 'read_file', arguments: { path: 'a.txt' } },
      clientCall('w2', 'get_time'),
      clientCall('w2', 'get_weather', { city: 'Oslo' }),
      clientCall('w3', 'get_time'),
    ]

    let prepared = 0
    const probe = {
      get: (name: string) =>
        name === 'call_client_tool'
          ? {
              prepareBatch(batch: typeof calls) {
                prepared += 1
                tool.prepareBatch!(batch)
              },
            }
          : name === 'read_file'
            ? { prepareBatch: () => {} }
            : undefined,
    }
    prepareToolBatch(probe, calls)
    // The same tool is asked once per batch, not once per call.
    expect(prepared).toBe(1)

    // w1 and w3 expect a single call and finish immediately; w2 waits for its second.
    await tool.execute(calls[0]!.arguments, {})
    expect(first.inFlight).toBe(false)
    await tool.execute(calls[2]!.arguments, {})
    expect(second.inFlight).toBe(true)
    await tool.execute(calls[3]!.arguments, {})
    expect(second.inFlight).toBe(false)
    await tool.execute(calls[4]!.arguments, {})
    expect(third.inFlight).toBe(false)
    expect((await second.completion).toolCalls.map((c) => c.name)).toEqual([
      'get_time',
      'get_weather',
    ])
  })

  it('resolves the window of a batch that omits conversation_id only when it is unambiguous', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 2000 })
    const tool = createClientTool(channel)
    const open = (conversationId: string) =>
      channel.startUserTurn({
        participantId: 'openai:api',
        conversationId,
        userText: 'run',
        catalog: CATALOG,
        stream: false,
      })
    const implicit = { participant_id: 'openai:api', name: 'get_weather' }
    const other = { participant_id: 'openai:api', name: 'get_time' }

    // One in-flight window: the batch targets it.
    const single = await open('solo')
    tool.prepareBatch!([
      { name: 'call_client_tool', arguments: implicit },
      { name: 'call_client_tool', arguments: other },
    ])
    await tool.execute(implicit, {})
    expect(single.inFlight).toBe(true)
    await tool.execute(other, {})
    expect(single.inFlight).toBe(false)

    // Several in-flight windows: nothing is announced, so each call is dispatched at once.
    const a = await open('multi-a')
    const b = await open('multi-b')
    tool.prepareBatch!([
      { name: 'call_client_tool', arguments: implicit },
      { name: 'call_client_tool', arguments: other },
    ])
    await expect(
      tool.execute({ ...implicit, conversation_id: 'multi-a' }, {}),
    ).resolves.toBeTruthy()
    expect(a.inFlight).toBe(false)
    await tool.execute({ ...other, conversation_id: 'multi-b' }, {})
    expect(b.inFlight).toBe(false)
  })

  it('works through a ToolRegistry when the loop announces the batch before executing it', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 2000 })
    const registry = new ToolRegistry()
    registry.register(
      createClientTool(channel, () => new Set(registry.definitions().map((d) => d.name))),
    )
    const turn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'reg',
      userText: 'run',
      catalog: CATALOG,
      stream: false,
    })
    const batch = [
      { id: 'tc-1', ...clientCall('reg', 'get_weather', { city: 'Taipei' }) },
      { id: 'tc-2', ...clientCall('reg', 'get_time') },
    ]

    prepareToolBatch(registry, batch)
    const results = []
    for (const call of batch) {
      results.push(await registry.invoke(call.id, call.name, call.arguments, {}))
    }
    expect(results.every((r) => !r.is_error)).toBe(true)
    expect((await turn.completion).toolCalls.map((c) => c.name)).toEqual([
      'get_weather',
      'get_time',
    ])
    expect(registry.definitions()[0]?.description).toBe(
      tr('tool_schema.description.call_client_tool'),
    )
  })
})
