import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClientMessageStore } from '../src/host/storage/clientStore.js'
import {
  ProactiveHub,
  type HubEvent,
  type ProactiveMessage,
} from '../src/host/bridge/proactiveHub.js'
import { CoworkerAgentOrchestrator } from '../src/host/bridge/agentOrchestrator.js'
import { normalizeConfig } from '../src/host/config.js'
import type { ConnectionPool, CoworkerConnectionStatus } from '../src/host/bridge/connectionPool.js'
import type {
  ApprovalOutcome,
  ApprovalWaterfall,
  DshAgentPresetRow,
  DshContext,
  DshStreamChunk,
  UserQuestionWaterfall,
} from '../src/host/dsh/types.js'

afterEach(() => {
  vi.useRealTimers()
})

function status(id: string, online = true): CoworkerConnectionStatus {
  return {
    id,
    displayName: id.toUpperCase(),
    mode: 'direct',
    baseUrl: 'https://coworker.example.com',
    enabled: true,
    online,
    status: online ? 'online' : 'offline',
    participantId: `coworker-dsh:d:${id}:rand`,
    registrationId: 'reg',
    latencyMs: 12,
    detail: null,
    permissionsMode: 'user',
    approvalsReviewer: 'user',
    actorId: id,
    local: null,
    nodeId: null,
  }
}

class StubPool {
  readonly posted: Array<{ id: string; type: string; payload: Record<string, unknown> }> = []
  readonly sent: Array<{ id: string; channelId: string; text: string }> = []
  readonly statuses = new Map<string, CoworkerConnectionStatus>()

  constructor(ids: readonly string[]) {
    for (const id of ids) this.statuses.set(id, status(id, true))
  }

  list(): CoworkerConnectionStatus[] {
    return [...this.statuses.values()]
  }

  statusOf(id: string): CoworkerConnectionStatus | null {
    return this.statuses.get(id) ?? null
  }

  async postDesktopEvent(
    id: string,
    type: string,
    payload: Record<string, unknown>,
    _conversationId?: string,
  ): Promise<string> {
    this.posted.push({ id, type, payload })
    return `dsh_msg_${this.posted.length}`
  }

  async sendText(
    id: string,
    input: { text: string; channelId: string },
  ): Promise<ProactiveMessage> {
    this.sent.push({ id, channelId: input.channelId, text: input.text })
    return {
      id: `sent-${this.sent.length}`,
      coworkerId: id,
      channelId: input.channelId,
      actor: 'user',
      text: input.text,
      attachments: [],
      extra: {},
      timestamp: new Date().toISOString(),
      fromUser: true,
    }
  }

  async diagnose(): Promise<never> {
    throw new Error('not implemented')
  }

  localDiagnose(): null {
    return null
  }
}

interface FakeAgentState {
  readonly agents: Map<string, Record<string, unknown>>
  readonly followups: Array<Record<string, unknown>>
  readonly appended: Array<Record<string, unknown>>
  readonly created: Array<Record<string, unknown>>
  readonly resumed: Array<Record<string, unknown>>
  readonly sessionEvents: Map<string, unknown[]>
  /** Session id -> assistant reply appended right after a followup is accepted. */
  readonly autoReplies: Map<string, string>
  readonly idleResolvers: Array<() => void>
  whenIdleCalls: number
}

function resolveIdleAgents(state: FakeAgentState): void {
  for (const resolve of state.idleResolvers.splice(0)) resolve()
}

function fakeAgent(id: string, state: FakeAgentState): Record<string, unknown> {
  return {
    id,
    status: 'idle',
    session: {
      id,
      header: { id },
      append(_type: string, message: Record<string, unknown>) {
        state.appended.push(message)
      },
    },
    followup(message: Record<string, unknown>) {
      state.followups.push(message)
      const reply = state.autoReplies.get(id)
      if (reply) {
        const events = state.sessionEvents.get(id) ?? []
        events.push({
          type: 'user/message',
          data: {
            role: 'user',
            content: (message['content'] as unknown[]) ?? [],
            source: message['source'],
          },
        })
        events.push({
          type: 'assistant/message',
          data: { role: 'assistant', content: [{ type: 'text', text: reply }] },
          timestamp: '2026-01-02T03:04:05.000Z',
        })
        state.sessionEvents.set(id, events)
      }
    },
    whenIdle: () => {
      state.whenIdleCalls += 1
      return new Promise<void>((resolve) => {
        state.idleResolvers.push(resolve)
      })
    },
  }
}

function fakeContext(
  options: { online?: boolean; presets?: string[]; subagents?: string[] } = {},
): {
  ctx: DshContext
  listeners: Map<string, (...args: unknown[]) => unknown>
  tools: Map<string, Record<string, unknown>>
  agents: FakeAgentState
  presets: { list: DshAgentPresetRow[] }
  sessionEvents: Map<string, unknown[]>
} {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const tools = new Map<string, Record<string, unknown>>()
  const services: Record<string, unknown> = {}
  const agents: FakeAgentState = {
    agents: new Map(),
    followups: [],
    appended: [],
    created: [],
    resumed: [],
    sessionEvents: new Map(),
    autoReplies: new Map(),
    idleResolvers: [],
    whenIdleCalls: 0,
  }
  const presetRows: DshAgentPresetRow[] = (options.presets ?? ['standard', 'cordis']).map(
    (id, index) => ({ id, name: id, isDefault: index === 0, description: `${id} preset` }),
  )
  const sessionRecords = () => [
    {
      header: {
        id: 'session-1',
        title: 'Real session title',
        cwd: 'C:/work/alpha',
        createdAt: new Date('2026-01-02T03:04:05Z').getTime(),
        agentPreset: 'cordis',
      },
      live: true,
    },
    {
      header: {
        id: 'session-2',
        cwd: 'C:/work/beta',
        createdAt: new Date('2026-01-01T03:04:05Z').getTime(),
      },
      live: false,
    },
    {
      header: {
        id: 'session-3',
        cwd: 'C:/work/alpha',
        createdAt: new Date('2026-01-03T03:04:05Z').getTime(),
      },
      live: false,
    },
  ]
  const ctxObject = {
    effect: () => () => {},
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    get: (name: string) => services[name],
    tools: {
      register: (definition: Record<string, unknown>) => {
        tools.set(String(definition['name']), definition)
        return () => tools.delete(String(definition['name']))
      },
    },
    agentPresets: {
      list: async () => presetRows,
      resolve: async (id?: string) =>
        presetRows.find((preset) => preset.id === id) ?? presetRows[0]!,
      mount: async () => ({}),
    },
    subagents: {
      getProvider: (name: string) =>
        (options.subagents ?? ['codex']).includes(name) ? { name } : undefined,
    },
    agents: {
      create: async (input: { sessionId: string; setup?: (ctx: unknown) => Promise<void> }) => {
        agents.created.push(input as unknown as Record<string, unknown>)
        const agent = fakeAgent(input.sessionId, agents)
        agents.agents.set(input.sessionId, agent)
        if (input.setup) await input.setup({})
        return { agent, dispose: async () => {} }
      },
      resume: async (input: { resumeSessionId: string }) => {
        agents.resumed.push(input as unknown as Record<string, unknown>)
        const agent =
          agents.agents.get(input.resumeSessionId) ?? fakeAgent(input.resumeSessionId, agents)
        agents.agents.set(input.resumeSessionId, agent)
        return { agent, dispose: async () => {} }
      },
      get: (id: string) => agents.agents.get(id),
      list: () => [...agents.agents.values()],
    },
    sessions: {
      list: () =>
        [...agents.agents.values()].map((agent) => (agent as { session: unknown }).session),
      get: (id: string) => agents.agents.get(id),
    },
    sessionQuery: {
      listSessions: async () => sessionRecords(),
      readSession: async (id: string) => {
        const events = agents.sessionEvents.get(id)
        const record = sessionRecords().find((item) => item.header.id === id)
        const agent = agents.agents.get(id) as
          { session?: { header?: Record<string, unknown> } } | undefined
        const header = record?.header ?? agent?.session?.header
        if (!header && events === undefined) return undefined
        return {
          ...(header ? { header } : {}),
          events: events ?? [],
        }
      },
    },
  }
  const ctx = ctxObject as unknown as DshContext
  services['tools'] = ctxObject.tools
  services['agents'] = ctxObject.agents
  services['agentPresets'] = ctxObject.agentPresets
  services['subagents'] = ctxObject.subagents
  services['sessions'] = ctxObject.sessions
  services['sessionQuery'] = ctxObject.sessionQuery
  return {
    ctx,
    listeners,
    tools,
    agents,
    presets: { list: presetRows },
    sessionEvents: agents.sessionEvents,
  }
}

function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    actorId: 'standard',
    displayName: 'Test DSH',
    coworkers: [
      {
        id: 'alpha',
        displayName: 'Alpha',
        mode: 'direct',
        baseUrl: 'https://coworker.example.com',
        enabled: true,
        permissionsMode: 'delegate',
        approvalsReviewer: 'coworker',
      },
      {
        id: 'beta',
        displayName: 'Beta',
        mode: 'direct',
        baseUrl: 'https://beta.example.com',
        enabled: true,
        permissionsMode: 'user',
        approvalsReviewer: 'none',
      },
    ],
    exposeAgents: { presets: null, subagents: null, allowLocalAgents: true },
    ...overrides,
  }
}

function messageFor(id: string, extra: Record<string, unknown> = {}): ProactiveMessage {
  return {
    id,
    coworkerId: 'alpha',
    channelId: 'main',
    actor: 'main',
    text: `Bridge ${id}`,
    attachments: [],
    extra,
    timestamp: new Date().toISOString(),
    fromUser: false,
  }
}

describe('proactive hub', () => {
  it('tracks unread counts, streams events, and routes commands', async () => {
    const events: HubEvent[] = []
    const commands: Array<{ id: string; payload: Record<string, unknown> }> = []
    const bridged: ProactiveMessage[] = []
    const hub = new ProactiveHub({
      toast: true,
      displayName: (id) => (id === 'alpha' ? 'Alpha' : id),
      broadcast: (event) => events.push(event),
      onCommand: (id, payload) => {
        commands.push({ id, payload })
      },
      onMessage: (message) => {
        bridged.push(message)
      },
    })
    hub.setStatus('alpha', 'online')
    await hub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'main',
      content: 'Hello from the main line',
      timestamp: '2026-01-02T00:00:00.000Z',
    })
    await hub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'sprite:writer',
      content: 'Sprite speaking',
      conversation_id: 'sprite:writer',
    })
    await hub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'bubble:bbl_1',
      content: 'Bubble takeover',
      extra: { bubble: { id: 'bbl_1', kind: 'reply' } },
    })
    expect(hub.messages('alpha', 'main')).toHaveLength(1)
    expect(hub.messages('alpha', 'sprite:writer')).toHaveLength(1)
    expect(hub.messages('alpha', 'bubble:bbl_1')).toHaveLength(1)
    expect(hub.unreadFor('alpha')).toBe(3)
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(true)
    expect(bridged).toHaveLength(3)

    hub.markRead('alpha', 'main')
    expect(hub.unreadFor('alpha')).toBe(2)

    await hub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'main',
      conversation_id: 'room:alpha',
      content: '',
      extra: { operation: 'list_conversations', request_id: 'r1' },
    })
    expect(commands).toHaveLength(1)
    expect(hub.messages('alpha', 'room:alpha')).toHaveLength(0)

    await hub.ingest('alpha', {
      type: 'room.message',
      data: {
        room: {
          id: 'frontend',
          name: 'Frontend',
          description: '',
          members: [{ id: 'main', kind: 'main', display_name: 'Main' }],
          default_unmentioned_policy: 'main_only',
          max_auto_hops: 2,
          updated_at: '2026-01-02T00:00:00.000Z',
        },
        message: {
          id: 1,
          seq: 1,
          message_id: 'msg-1',
          speaker_kind: 'main',
          speaker_id: 'main',
          speaker_name: 'Main',
          content: 'Room hello',
          created_at: '2026-01-02T00:00:00.000Z',
          mentions: [],
          attachments: [],
          extra: {},
        },
        mentions: [],
      },
    })
    expect(hub.rooms('alpha')).toHaveLength(1)
    expect(hub.roomMessages('alpha', 'frontend')).toHaveLength(1)
    expect(hub.unreadByChannel('alpha')['room:frontend']).toBe(1)

    await hub.ingest('alpha', {
      type: 'attention.updated',
      data: { owner_id: 'main', policy: { version: 3, active_focus: ['room'] } },
    })
    expect(hub.attention('alpha')?.['version']).toBe(3)
    expect(hub.baseline()['totalUnread']).toBe(3)
  })

  it('never leaks command prompts into chat tabs or toasts', async () => {
    const events: HubEvent[] = []
    const commands: Array<Record<string, unknown>> = []
    const hub = new ProactiveHub({
      toast: true,
      broadcast: (event) => events.push(event),
      onCommand: (_id, payload) => {
        commands.push(payload)
      },
    })
    await hub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'main',
      conversation_id: 'main',
      content: 'Please start a local agent',
      extra: {
        operation: 'start_local_agent',
        request_id: 'r1',
        prompt: 'Please start a local agent',
      },
    })
    expect(commands).toHaveLength(1)
    expect(hub.messages('alpha', 'main')).toHaveLength(0)
    expect(hub.unreadFor('alpha')).toBe(0)
    expect(events.some((event) => event.type === 'coworker.message')).toBe(false)
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(false)
  })

  it('routes a direct local-session conversation to onSessionMessage instead of human chat', async () => {
    const events: HubEvent[] = []
    const routed: Array<{ coworkerId: string; payload: Record<string, unknown> }> = []
    const hub = new ProactiveHub({
      toast: true,
      broadcast: (event) => events.push(event),
      onSessionMessage: (coworkerId, payload) => {
        routed.push({ coworkerId, payload })
        return true
      },
    })
    await hub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'main',
      conversation_id: 'session-42',
      content: 'status?',
    })
    expect(routed).toHaveLength(1)
    expect(routed[0]!.payload['conversation_id']).toBe('session-42')
    expect(hub.messages('alpha', 'session-42')).toHaveLength(0)
    expect(events.some((event) => event.type === 'coworker.message')).toBe(false)
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(false)

    // A frame the session handler declines still becomes an ordinary chat message.
    const fallbackHub = new ProactiveHub({ toast: true, onSessionMessage: () => false })
    await fallbackHub.ingest('alpha', {
      type: 'chat.reply',
      actor: 'main',
      conversation_id: 'session-42',
      content: 'hello',
    })
    expect(fallbackHub.messages('alpha', 'session-42')).toHaveLength(1)
  })
})

describe('proactive hub mute', () => {
  function roomFrame(
    content: string,
    mentions: readonly string[] = [],
    extra: Record<string, unknown> = {},
    messageId = `m-${Math.random().toString(36).slice(2)}`,
  ): Record<string, unknown> {
    return {
      type: 'room.message',
      data: {
        room: {
          id: 'frontend',
          name: 'Frontend',
          description: '',
          members: [
            { id: 'user', kind: 'user', display_name: 'Alice' },
            { id: 'main', kind: 'main', display_name: 'Main' },
          ],
          default_unmentioned_policy: 'member_modes',
          max_auto_hops: 0,
          updated_at: '2026-01-02T00:00:00.000Z',
        },
        message: {
          message_id: messageId,
          speaker_kind: 'main',
          speaker_id: 'main',
          speaker_name: 'Main',
          content,
          created_at: '2026-01-02T00:00:00.000Z',
          attachments: [],
          extra,
        },
        mentions,
      },
    }
  }

  it('keeps a mentions-only room quiet while still delivering the message', async () => {
    const events: HubEvent[] = []
    const hub = new ProactiveHub({
      channelNotifications: { 'alpha::room:frontend': 'mentions' },
      userName: 'Alice',
      broadcast: (event) => events.push(event),
    })
    await hub.ingest('alpha', roomFrame('regular room chatter', [], {}, 'm1'))
    expect(hub.roomMessages('alpha', 'frontend')).toHaveLength(1)
    expect(events.some((event) => event.type === 'coworker.room.message')).toBe(true)
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(false)

    await hub.ingest('alpha', roomFrame('@Alice can you look?', ['user'], {}, 'm2'))
    const mentionNotify = events.find(
      (event) => event.type === 'coworker.notify' && event.data.mentioned === true,
    )
    expect(mentionNotify).toBeDefined()

    events.length = 0
    await hub.ingest('alpha', roomFrame('@所有人 please read', [], {}, 'm3'))
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(true)

    events.length = 0
    await hub.ingest('alpha', roomFrame('@all standup now', [], {}, 'm4'))
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(true)

    events.length = 0
    await hub.ingest('alpha', roomFrame('everyone please read', [], { mention_all: true }, 'm5'))
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(true)
  })

  it('downgrades @all to an ordinary message when the room ignores it', async () => {
    const events: HubEvent[] = []
    const hub = new ProactiveHub({
      channelNotifications: { 'alpha::room:frontend': 'mentions' },
      silentMentionAll: ['alpha::room:frontend'],
      userName: 'Alice',
      broadcast: (event) => events.push(event),
    })
    await hub.ingest(
      'alpha',
      roomFrame('@所有人 please read', ['user'], { mention_all: true }, 'm1'),
    )
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(false)

    await hub.ingest('alpha', roomFrame('@Alice direct', ['user'], {}, 'm2'))
    expect(
      events.some((event) => event.type === 'coworker.notify' && event.data.mentioned === true),
    ).toBe(true)
  })

  it('silences a room entirely at the off level', async () => {
    const events: HubEvent[] = []
    const hub = new ProactiveHub({
      channelNotifications: { 'alpha::room:frontend': 'off' },
      userName: 'Alice',
      broadcast: (event) => events.push(event),
    })
    await hub.ingest('alpha', roomFrame('@Alice can you look?', ['user'], {}, 'm1'))
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(false)
    expect(hub.roomMessages('alpha', 'frontend')).toHaveLength(1)
  })

  it('mutes chat notifications but re-enables them after applyConfig', async () => {
    const events: HubEvent[] = []
    const hub = new ProactiveHub({
      channelNotifications: { 'alpha::main': 'mentions' },
      broadcast: (event) => events.push(event),
    })
    await hub.ingest('alpha', { type: 'chat.reply', actor: 'main', content: 'quiet hello' })
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(false)
    expect(hub.messages('alpha', 'main')).toHaveLength(1)

    hub.applyConfig({ channelNotifications: {} })
    await hub.ingest('alpha', { type: 'chat.reply', actor: 'main', content: 'audible hello' })
    expect(events.some((event) => event.type === 'coworker.notify')).toBe(true)
  })
})

describe('agent orchestrator workbench operations', () => {
  function makeOrchestrator(
    ctx: DshContext,
    pool: StubPool,
    config: Record<string, unknown> = rawConfig(),
  ): CoworkerAgentOrchestrator {
    return new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig(config),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
  }

  function resultOf(pool: StubPool, requestId: string): Record<string, unknown> {
    return (
      pool.posted.find(
        (entry) =>
          entry.type === 'desktop.command.result' && entry.payload['request_id'] === requestId,
      )?.payload ?? {}
    )
  }

  it('no longer publishes actor snapshots', async () => {
    const { ctx } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    expect('publishSnapshots' in orchestrator).toBe(false)
    expect('startSnapshots' in orchestrator).toBe(false)
    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'status', request_id: 'r-snapshot-check' },
    })
    expect(pool.posted.some((entry) => entry.type === 'desktop.actor.snapshot')).toBe(false)
    orchestrator.dispose()
  })

  it('lists projects with query, live_only, and limit filters', async () => {
    const { ctx } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'list_projects', request_id: 'r-projects' },
    })
    const all = resultOf(pool, 'r-projects')
    expect(all['ok']).toBe(true)
    expect(all['total']).toBe(2)
    const projects = all['projects'] as Array<Record<string, unknown>>
    expect(projects.map((project) => project['project_id'])).toEqual(['alpha', 'beta'])
    expect(projects[0]).toMatchObject({
      project_id: 'alpha',
      name: 'alpha',
      path: 'C:/work/alpha',
      conversation_count: 2,
      live_count: 1,
    })
    expect(projects[1]).toMatchObject({ project_id: 'beta', conversation_count: 1, live_count: 0 })

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'list_projects',
        request_id: 'r-projects-filter',
        filter: { query: 'BET', live_only: false, limit: 1 },
      },
    })
    const filtered = resultOf(pool, 'r-projects-filter')
    expect(filtered['total']).toBe(1)
    expect((filtered['projects'] as Array<Record<string, unknown>>)[0]?.['project_id']).toBe('beta')

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'list_projects', request_id: 'r-projects-live', live_only: true },
    })
    const liveOnly = resultOf(pool, 'r-projects-live')
    expect(
      (liveOnly['projects'] as Array<Record<string, unknown>>).map((p) => p['project_id']),
    ).toEqual(['alpha'])
    orchestrator.dispose()
  })

  it('lists conversations with project, cwd, query, live, and limit filters', async () => {
    const { ctx } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'list_conversations', request_id: 'r-list-all' },
    })
    const all = resultOf(pool, 'r-list-all')
    expect(all['total']).toBe(3)
    expect((all['conversations'] as Array<Record<string, unknown>>)[0]?.['conversation_id']).toBe(
      'session-3',
    )

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'list_conversations',
        request_id: 'r-list-project',
        filter: { project_id: 'ALPHA' },
      },
    })
    const byProject = resultOf(pool, 'r-list-project')
    expect(
      (byProject['conversations'] as Array<Record<string, unknown>>).map(
        (c) => c['conversation_id'],
      ),
    ).toEqual(['session-3', 'session-1'])

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'list_conversations',
        request_id: 'r-list-cwd',
        cwd: 'C:\\Work\\Alpha\\',
      },
    })
    expect(resultOf(pool, 'r-list-cwd')['total']).toBe(2)

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'list_conversations',
        request_id: 'r-list-live',
        filter: { live_only: true },
      },
    })
    expect(
      (resultOf(pool, 'r-list-live')['conversations'] as Array<Record<string, unknown>>).map(
        (c) => c['conversation_id'],
      ),
    ).toEqual(['session-1'])

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'list_conversations',
        request_id: 'r-list-query',
        filter: { query: 'REAL', limit: 1 },
      },
    })
    const byQuery = resultOf(pool, 'r-list-query')
    expect(byQuery['total']).toBe(1)
    expect(
      (byQuery['conversations'] as Array<Record<string, unknown>>)[0]?.['conversation_id'],
    ).toBe('session-1')
    orchestrator.dispose()
  })

  it('reports live capabilities for the calling coworker', async () => {
    const { ctx } = fakeContext({ presets: ['standard', 'ptc', 'cordis'], subagents: ['codex'] })
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'get_capabilities', request_id: 'r-cap' },
    })
    const capabilities = resultOf(pool, 'r-cap')['capabilities'] as Record<string, unknown>
    expect(capabilities['actor_id']).toBe('standard')
    expect(capabilities['display_name']).toBe('Test DSH')
    expect(capabilities['local_agents']).toBe(true)
    expect(capabilities['permissions_mode']).toBe('delegate')
    expect(capabilities['approvals_reviewer']).toBe('coworker')
    expect((capabilities['presets'] as Array<Record<string, unknown>>).map((p) => p['id'])).toEqual(
      ['standard', 'ptc', 'cordis'],
    )
    expect(capabilities['subagents']).toEqual(['codex'])
    expect(capabilities['operations']).toContain('read_conversation')
    expect(capabilities['operations']).toContain('cancel_local_agent')
    orchestrator.dispose()
  })

  it('reads a conversation defensively from wrapped and direct events', async () => {
    const { ctx, sessionEvents } = fakeContext()
    const longText = 'x'.repeat(120)
    sessionEvents.set('session-1', [
      { type: 'user/message', data: { role: 'user', content: 'plain user string' } },
      {
        type: 'assistant/message',
        data: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'first assistant block' },
            { type: 'text', text: 'second assistant block' },
          ],
          source: { kind: 'coworker', coworkerId: 'alpha' },
        },
        timestamp: '2026-01-02T03:04:05.000Z',
      },
      { role: 'user', content: longText },
      { type: 'assistant/message', data: { role: 'assistant', content: [] } },
      { type: 'tool/result', data: { role: 'tool', content: 'ignored' } },
    ])
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'read_conversation',
        request_id: 'r-read',
        session_id: 'session-1',
        limit: 2,
        max_chars: 50,
      },
    })
    const read = resultOf(pool, 'r-read')
    expect(read['ok']).toBe(true)
    expect(read['conversation_id']).toBe('session-1')
    expect(read['title']).toBe('Real session title')
    expect(read['project_id']).toBe('alpha')
    expect(read['mode']).toBe('cordis')
    expect(read['live']).toBe(true)
    expect(read['message_count']).toBe(3)
    const messages = read['messages'] as Array<Record<string, unknown>>
    expect(messages).toHaveLength(2)
    expect(messages[0]?.['role']).toBe('assistant')
    expect(messages[0]?.['text']).toBe('first assistant block\nsecond assistant block')
    expect(messages[1]?.['role']).toBe('user')
    expect(String(messages[1]?.['text'])).toHaveLength(50)
    expect(String(messages[1]?.['text'])).toMatch(/…$/)

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'read_conversation',
        request_id: 'r-read-alias',
        conversation_id: 'session-1',
      },
    })
    expect(resultOf(pool, 'r-read-alias')['ok']).toBe(true)

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'get_conversation_summary',
        request_id: 'r-read-missing',
        session_id: 'nope',
      },
    })
    expect(resultOf(pool, 'r-read-missing')).toMatchObject({
      ok: false,
      error: 'conversation not found: nope',
    })
    orchestrator.dispose()
  })

  it('reports workbench status and ping', async () => {
    const { ctx, agents } = fakeContext()
    agents.agents.set('live-1', fakeAgent('live-1', agents))
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'status', request_id: 'r-status' },
    })
    const statusPayload = resultOf(pool, 'r-status')['status'] as Record<string, unknown>
    expect(statusPayload['actor_id']).toBe('standard')
    expect(statusPayload['display_name']).toBe('Test DSH')
    expect(statusPayload['local_agents']).toBe(true)
    expect(statusPayload['live_session_count']).toBe(1)
    expect(statusPayload['id']).toBe('alpha')

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'ping', request_id: 'r-ping' },
    })
    expect(resultOf(pool, 'r-ping')['ok']).toBe(true)
    orchestrator.dispose()
  })

  it('starts, resumes, and cancels local agents', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'start_local_agent',
        request_id: 'r-create',
        preset: 'cordis',
        prompt: 'Do the thing',
      },
    })
    const createResult = resultOf(pool, 'r-create')
    expect(createResult['ok']).toBe(true)
    expect(typeof createResult['session_id']).toBe('string')
    expect(createResult['created']).toBe(true)
    expect(agents.followups).toHaveLength(1)
    expect(agents.created[0]?.['meta']).toMatchObject({ agentPreset: 'cordis' })

    const sessionId = String(createResult['session_id'])
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'resume_local_agent',
        request_id: 'r-resume',
        session_id: sessionId,
        prompt: 'Continue',
      },
    })
    expect(resultOf(pool, 'r-resume')).toMatchObject({ resumed: true, live_reused: true })
    expect(agents.resumed).toHaveLength(0)
    expect(agents.followups).toHaveLength(2)

    // Cancelling a live agent reports whether a cancel hook actually ran.
    ;(agents.agents.get(sessionId) as Record<string, unknown>)['cancel'] = () => {}
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'cancel_local_agent',
        request_id: 'r-cancel',
        conversation_id: sessionId,
      },
    })
    expect(resultOf(pool, 'r-cancel')).toMatchObject({
      ok: true,
      session_id: sessionId,
      cancelled: true,
    })

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'cancel_local_agent', request_id: 'r-cancel-cold', session_id: 'cold' },
    })
    expect(resultOf(pool, 'r-cancel-cold')).toMatchObject({ session_id: 'cold', cancelled: false })
    orchestrator.dispose()
  })

  it('uses the teammate default agent preset and assign_local_agent semantics', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool, {
      ...rawConfig(),
      coworkers: [
        {
          id: 'alpha',
          displayName: 'Alpha',
          mode: 'direct',
          baseUrl: 'https://coworker.example.com',
          enabled: true,
          agentPreset: 'cordis',
        },
      ],
    })
    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'start_local_agent', request_id: 'r-default-preset', prompt: 'Go' },
    })
    expect(agents.created[0]?.['meta']).toMatchObject({ agentPreset: 'cordis' })
    expect(resultOf(pool, 'r-default-preset')['preset']).toBe('cordis')
    const liveSession = String(resultOf(pool, 'r-default-preset')['session_id'])

    const createdBefore = agents.created.length
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'assign_local_agent',
        request_id: 'r-assign-existing',
        session_id: liveSession,
        prompt: 'Assign existing',
      },
    })
    expect(resultOf(pool, 'r-assign-existing')).toMatchObject({ resumed: true, live_reused: true })
    expect(agents.created).toHaveLength(createdBefore)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'assign_local_agent', request_id: 'r-assign-new', prompt: 'Assign new' },
    })
    expect(resultOf(pool, 'r-assign-new')['created']).toBe(true)
    expect(agents.created).toHaveLength(createdBefore + 1)
    orchestrator.dispose()
  })

  it('rejects unsupported operations without throwing', async () => {
    const { ctx } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'explode', request_id: 'r-bad' },
    })
    expect(resultOf(pool, 'r-bad')).toMatchObject({
      ok: false,
      error: 'unsupported operation: explode',
    })
    orchestrator.dispose()
  })
})

describe('bidirectional local-session dialogue', () => {
  function makeOrchestrator(
    ctx: DshContext,
    pool: StubPool,
    config: Record<string, unknown> = rawConfig(),
  ): CoworkerAgentOrchestrator {
    return new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig(config),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
  }

  function deliveredText(message: Record<string, unknown> | undefined): string {
    const content = (message?.['content'] as Array<{ type: string; text: string }>) ?? []
    return content.map((block) => block.text).join('\n')
  }

  it('injects the collaboration hint once per (session, coworker)', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha', 'beta'])
    const orchestrator = makeOrchestrator(ctx, pool)
    agents.agents.set('session-a', fakeAgent('session-a', agents))
    agents.agents.set('session-b', fakeAgent('session-b', agents))

    expect(
      await orchestrator.handleSessionMessage('alpha', {
        conversation_id: 'session-a',
        content: 'first',
        actor: 'main',
      }),
    ).toBe(true)
    const first = deliveredText(agents.followups[0])
    expect(first).toContain('CoWorker 协作消息')
    expect(first).toContain('Alpha')
    expect(first).toContain('id=alpha')
    expect(first).toContain('first')
    const source = (agents.followups[0]?.['source'] as Record<string, unknown>) ?? {}
    expect(source).toMatchObject({ kind: 'coworker', coworkerId: 'alpha', coworkerName: 'Alpha' })

    await orchestrator.handleSessionMessage('alpha', {
      conversation_id: 'session-a',
      content: 'second',
    })
    expect(deliveredText(agents.followups[1])).toBe('second')
    expect(agents.followups[1]?.['source']).toMatchObject({ coworkerId: 'alpha' })

    // A different coworker gets its own hint in the same session.
    await orchestrator.handleSessionMessage('beta', {
      conversation_id: 'session-a',
      content: 'third',
    })
    expect(deliveredText(agents.followups[2])).toContain('CoWorker 协作消息')
    expect(deliveredText(agents.followups[2])).toContain('id=beta')

    // The same coworker gets a fresh hint in a different session.
    await orchestrator.handleSessionMessage('alpha', {
      conversation_id: 'session-b',
      content: 'fourth',
    })
    expect(deliveredText(agents.followups[3])).toContain('CoWorker 协作消息')
    orchestrator.dispose()
  })

  it('does not repeat the hint when the persisted session already has that coworker', async () => {
    const { ctx, agents, sessionEvents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    agents.agents.set('resumed-session', fakeAgent('resumed-session', agents))
    sessionEvents.set('resumed-session', [
      {
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: 'earlier message' }],
          source: { kind: 'coworker', coworkerId: 'alpha' },
        },
      },
    ])
    await orchestrator.handleSessionMessage('alpha', {
      conversation_id: 'resumed-session',
      content: 'after restart',
    })
    expect(deliveredText(agents.followups[0])).toBe('after restart')
    orchestrator.dispose()
  })

  it('declines unknown sessions and warns when local agents are disabled', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    expect(
      await orchestrator.handleSessionMessage('alpha', {
        conversation_id: 'unknown-session',
        content: 'hello',
      }),
    ).toBe(false)

    const disabled = makeOrchestrator(ctx, pool, {
      ...rawConfig(),
      exposeAgents: { presets: null, subagents: null, allowLocalAgents: false },
    })
    agents.agents.set('session-disabled', fakeAgent('session-disabled', agents))
    expect(
      await disabled.handleSessionMessage('alpha', {
        conversation_id: 'session-disabled',
        content: 'hello',
      }),
    ).toBe(true)
    const error = pool.posted.find((entry) => entry.type === 'desktop.error')
    expect(error?.payload['conversation_id']).toBe('session-disabled')
    expect(String(error?.payload['message'])).toContain('本地代理')
    expect(agents.followups).toHaveLength(0)
    disabled.dispose()
    orchestrator.dispose()
  })

  it('sends send_to_coworker events with the session id and never impersonates main', async () => {
    const { ctx, tools, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    orchestrator.registerTools()
    const agent = fakeAgent('session-1', agents)
    agents.agents.set('session-1', agent)
    const send = tools.get('send_to_coworker')!
    const result = (await (send['execute'] as (args: unknown, exec: unknown) => Promise<unknown>)(
      { coworker: 'alpha', message: 'Progress update' },
      { signal: new AbortController().signal, agent },
    )) as Record<string, unknown>
    expect(result['delivered']).toBe(true)
    expect(result['messageId']).toBe('dsh_msg_1')
    expect(pool.sent).toEqual([])
    const posted = pool.posted.find((entry) => entry.type === 'desktop.thread.event')
    expect(posted?.payload).toMatchObject({
      message: 'Progress update',
      session_id: 'session-1',
      source_kind: 'local_agent',
      actor_id: 'standard',
    })

    // The fallback for a non-session caller keeps working without a session id.
    await (send['execute'] as (args: unknown, exec: unknown) => Promise<unknown>)(
      { coworker: 'alpha', message: 'No session' },
      { signal: new AbortController().signal },
    )
    const fallback = pool.posted.filter((entry) => entry.type === 'desktop.thread.event')[1]
    expect(fallback?.payload['session_id']).toBeUndefined()
    orchestrator.dispose()
  })

  it('isolates awaitReply by session id', async () => {
    const { ctx, tools, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    orchestrator.registerTools()
    const agent = fakeAgent('session-1', agents)
    agents.agents.set('session-1', agent)
    const send = tools.get('send_to_coworker')!
    const promise = (send['execute'] as (args: unknown, exec: unknown) => Promise<unknown>)(
      { coworker: 'alpha', message: 'Ping', awaitReply: true },
      { signal: new AbortController().signal, agent },
    ) as Promise<Record<string, unknown>>

    // A human main-chat reply must not satisfy a session-scoped waiter.
    await orchestrator.handleIncomingMessage({
      ...messageFor('main-reply'),
      channelId: 'main',
      text: 'from the human chat',
    })
    // A reply on the right session resolves it.
    await orchestrator.handleSessionMessage('alpha', {
      conversation_id: 'session-1',
      content: 'from the session',
    })
    const result = await promise
    expect(result['reply']).toBe('from the session')
    orchestrator.dispose()
  })

  it('auto-replies with the final assistant answer when send_to_coworker was not used', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    agents.autoReplies.set('session-auto', 'the final answer')
    agents.agents.set('session-auto', fakeAgent('session-auto', agents))
    await orchestrator.handleSessionMessage('alpha', {
      conversation_id: 'session-auto',
      content: 'work on it',
    })
    expect(agents.followups).toHaveLength(1)
    expect(pool.posted.some((entry) => entry.payload['auto_reply'] === true)).toBe(false)
    resolveIdleAgents(agents)
    await vi.waitFor(() => {
      expect(pool.posted.some((entry) => entry.payload['auto_reply'] === true)).toBe(true)
    })
    const auto = pool.posted.find((entry) => entry.payload['auto_reply'] === true)
    expect(auto?.type).toBe('desktop.thread.event')
    expect(auto?.payload).toMatchObject({
      message: 'the final answer',
      session_id: 'session-auto',
      source_kind: 'local_agent',
    })
    orchestrator.dispose()
  })

  it('suppresses the whenIdle auto-reply when send_to_coworker answered the turn', async () => {
    const { ctx, tools, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    orchestrator.registerTools()
    agents.autoReplies.set('session-explicit', 'duplicated final answer')
    const agent = fakeAgent('session-explicit', agents)
    agents.agents.set('session-explicit', agent)
    await orchestrator.handleSessionMessage('alpha', {
      conversation_id: 'session-explicit',
      content: 'work on it',
    })
    const send = tools.get('send_to_coworker')!
    await (send['execute'] as (args: unknown, exec: unknown) => Promise<unknown>)(
      { coworker: 'alpha', message: 'explicit reply' },
      { signal: new AbortController().signal, agent },
    )
    resolveIdleAgents(agents)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(pool.posted.some((entry) => entry.payload['auto_reply'] === true)).toBe(false)
    orchestrator.dispose()
  })

  it('never auto-forwards human-initiated turns', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig({
        ...rawConfig(),
        proactiveBridge: { mode: 'followup', targetMode: 'coworker' },
      }),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    agents.agents.set('bridge-session', fakeAgent('bridge-session', agents))
    await orchestrator.handleIncomingMessage({
      ...messageFor('human'),
      extra: { target_session_id: 'bridge-session' },
    })
    expect(agents.followups).toHaveLength(1)
    expect(agents.whenIdleCalls).toBe(0)
    expect(pool.posted.some((entry) => entry.payload['auto_reply'] === true)).toBe(false)
    orchestrator.dispose()
  })
})

describe('agent orchestrator tools and approvals', () => {
  function makeOrchestrator(
    ctx: DshContext,
    pool: StubPool,
    extra: Record<string, unknown> = {},
  ): CoworkerAgentOrchestrator {
    return new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig(rawConfig()),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
      ...extra,
    })
  }

  it('registers list_coworkers and send_to_coworker tools', async () => {
    const { ctx, tools } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    orchestrator.registerTools()
    expect(tools.has('list_coworkers')).toBe(true)
    expect(tools.has('send_to_coworker')).toBe(true)
    const list = tools.get('list_coworkers')!
    const listed = (await (list['execute'] as (args: unknown) => Promise<unknown>)({
      includeOffline: true,
    })) as { coworkers: Array<Record<string, unknown>> }
    expect(listed.coworkers[0]?.['id']).toBe('alpha')
    const send = tools.get('send_to_coworker')!
    const result = (await (send['execute'] as (args: unknown, exec: unknown) => Promise<unknown>)(
      { coworker: 'alpha', message: 'Hello' },
      { signal: new AbortController().signal },
    )) as Record<string, unknown>
    expect(result['delivered']).toBe(true)
    expect(pool.posted[0]?.type).toBe('desktop.thread.event')
    expect(pool.sent).toEqual([])
    orchestrator.dispose()
  })

  it('waits for a reply when send_to_coworker requests one', async () => {
    const { ctx, tools } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)
    orchestrator.registerTools()
    const send = tools.get('send_to_coworker')!
    const promise = (send['execute'] as (args: unknown, exec: unknown) => Promise<unknown>)(
      { coworker: 'alpha', message: 'Ping', awaitReply: true },
      { signal: new AbortController().signal },
    ) as Promise<Record<string, unknown>>
    setTimeout(() => {
      void orchestrator.handleIncomingMessage({
        id: 'reply-1',
        coworkerId: 'alpha',
        channelId: 'main',
        actor: 'main',
        text: 'Pong',
        attachments: [],
        extra: {},
        timestamp: new Date().toISOString(),
        fromUser: false,
      })
    }, 10)
    const result = await promise
    expect(result['reply']).toBe('Pong')
    expect(result['timedOut']).toBeUndefined()
    orchestrator.dispose()
  })

  it('delegates approvals to a teammate and resolves them through resolve_request', async () => {
    const { ctx, listeners } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool, { approvalTimeoutMs: 1_000 })
    orchestrator.attachHooks()
    const handler = listeners.get('approval/request') as unknown as ApprovalWaterfall
    expect(handler).toBeDefined()
    const next = vi.fn(async (): Promise<ApprovalOutcome> => 'unavailable')
    const outcomePromise = handler({ toolName: 'bash', reason: 'needs shell' }, next)
    await vi.waitFor(() => {
      expect(pool.posted.some((entry) => entry.type === 'desktop.approval.requested')).toBe(true)
    })
    const request = pool.posted.find((entry) => entry.type === 'desktop.approval.requested')!
    const requestId = String(request.payload['request_id'])
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'resolve_request',
        request_id: requestId,
        decision: 'accept',
      },
    })
    await expect(outcomePromise).resolves.toBe('allowed-once')
    expect(next).not.toHaveBeenCalled()
    expect(pool.posted.some((entry) => entry.type === 'desktop.server_request.resolved')).toBe(true)
    orchestrator.dispose()
  })

  it('fails closed when a delegated approval times out or is denied', async () => {
    const { ctx, listeners } = fakeContext()
    const pool = new StubPool(['alpha'])
    const denied = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig({
        ...rawConfig(),
        coworkers: [
          {
            id: 'alpha',
            displayName: 'Alpha',
            baseUrl: 'https://coworker.example.com',
            permissionsMode: 'deny',
            approvalsReviewer: 'coworker',
          },
        ],
      }),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    denied.attachHooks()
    const deniedHandler = listeners.get('approval/request') as unknown as ApprovalWaterfall
    await expect(deniedHandler({ toolName: 'bash' }, async () => 'unavailable')).resolves.toBe(
      'rejected',
    )
    denied.dispose()

    listeners.clear()
    const timeout = makeOrchestrator(ctx, pool, { approvalTimeoutMs: 20 })
    timeout.attachHooks()
    const timeoutHandler = listeners.get('approval/request') as unknown as ApprovalWaterfall
    await expect(timeoutHandler({ toolName: 'bash' }, async () => 'unavailable')).resolves.toBe(
      'rejected',
    )
    timeout.dispose()
  })

  it('forwards user questions and returns answers from resolve_request', async () => {
    const { ctx, listeners } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool, { approvalTimeoutMs: 1_000 })
    orchestrator.attachHooks()
    const handler = listeners.get('user-questions/request') as unknown as UserQuestionWaterfall
    const answerPromise = handler(
      {
        questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
      },
      async () => ({ answers: [] }),
    )
    await vi.waitFor(() => {
      expect(pool.posted.some((entry) => entry.type === 'desktop.user_input.requested')).toBe(true)
    })
    const request = pool.posted.find((entry) => entry.type === 'desktop.user_input.requested')!
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'resolve_request',
        request_id: String(request.payload['request_id']),
        answers: [{ id: 'q1', selected: ['B'] }],
      },
    })
    await expect(answerPromise).resolves.toEqual({
      answers: [{ id: 'q1', selected: ['B'] }],
    })
    orchestrator.dispose()
  })

  it('routes proactive messages by targetMode and message.extra overrides', async () => {
    const makeMessage = (id: string, extra: Record<string, unknown> = {}): ProactiveMessage => ({
      ...messageFor(id, extra),
    })

    // coworker (no live agent) continues the newest recorded conversation.
    {
      const { ctx, agents } = fakeContext()
      const orchestrator = new CoworkerAgentOrchestrator({
        ctx,
        config: normalizeConfig({
          ...rawConfig(),
          proactiveBridge: { mode: 'followup', targetMode: 'coworker' },
        }),
        pool: new StubPool(['alpha']) as unknown as ConnectionPool,
        hub: new ProactiveHub(),
      })
      await orchestrator.handleIncomingMessage(makeMessage('coworker'))
      expect(agents.resumed[0]).toMatchObject({ resumeSessionId: 'session-3' })
      expect(agents.followups).toHaveLength(1)
      orchestrator.dispose()
    }

    // latest prefers a live agent over any recorded session.
    {
      const { ctx, agents } = fakeContext()
      const live = fakeAgent('live-latest', agents)
      agents.agents.set('live-latest', live)
      const orchestrator = new CoworkerAgentOrchestrator({
        ctx,
        config: normalizeConfig({
          ...rawConfig(),
          proactiveBridge: { mode: 'notice', targetMode: 'latest' },
        }),
        pool: new StubPool(['alpha']) as unknown as ConnectionPool,
        hub: new ProactiveHub(),
      })
      await orchestrator.handleIncomingMessage(makeMessage('latest-live'))
      expect(agents.resumed).toHaveLength(0)
      expect(agents.followups).toHaveLength(0)
      expect(agents.appended).toHaveLength(1)
      orchestrator.dispose()
    }

    // new always creates a fresh DSH session.
    {
      const { ctx, agents } = fakeContext()
      const orchestrator = new CoworkerAgentOrchestrator({
        ctx,
        config: normalizeConfig({
          ...rawConfig(),
          proactiveBridge: { mode: 'followup', targetMode: 'new' },
        }),
        pool: new StubPool(['alpha']) as unknown as ConnectionPool,
        hub: new ProactiveHub(),
      })
      await orchestrator.handleIncomingMessage(makeMessage('new'))
      expect(agents.created).toHaveLength(1)
      expect(agents.followups).toHaveLength(1)
      orchestrator.dispose()
    }

    // fixed resumes a configured cold session.
    {
      const { ctx, agents } = fakeContext()
      const orchestrator = new CoworkerAgentOrchestrator({
        ctx,
        config: normalizeConfig({
          ...rawConfig(),
          proactiveBridge: {
            mode: 'followup',
            targetMode: 'fixed',
            sessionId: 'fixed-session',
          },
        }),
        pool: new StubPool(['alpha']) as unknown as ConnectionPool,
        hub: new ProactiveHub(),
      })
      await orchestrator.handleIncomingMessage(makeMessage('fixed'))
      expect(agents.resumed[0]).toMatchObject({ resumeSessionId: 'fixed-session' })
      expect(agents.followups).toHaveLength(1)
      orchestrator.dispose()
    }

    // A per-message target session overrides the configured policy.
    {
      const { ctx, agents } = fakeContext()
      const orchestrator = new CoworkerAgentOrchestrator({
        ctx,
        config: normalizeConfig({
          ...rawConfig(),
          proactiveBridge: { mode: 'followup', targetMode: 'new' },
        }),
        pool: new StubPool(['alpha']) as unknown as ConnectionPool,
        hub: new ProactiveHub(),
      })
      await orchestrator.handleIncomingMessage(
        makeMessage('explicit', { target_session_id: 'chosen-session' }),
      )
      expect(agents.created).toHaveLength(0)
      expect(agents.resumed[0]).toMatchObject({ resumeSessionId: 'chosen-session' })
      orchestrator.dispose()
    }

    // A message can also force a brand-new session under a fixed policy.
    {
      const { ctx, agents } = fakeContext()
      const orchestrator = new CoworkerAgentOrchestrator({
        ctx,
        config: normalizeConfig({
          ...rawConfig(),
          proactiveBridge: {
            mode: 'followup',
            targetMode: 'fixed',
            sessionId: 'fixed-session',
          },
        }),
        pool: new StubPool(['alpha']) as unknown as ConnectionPool,
        hub: new ProactiveHub(),
      })
      await orchestrator.handleIncomingMessage(makeMessage('forced-new', { new_session: true }))
      expect(agents.resumed).toHaveLength(0)
      expect(agents.created).toHaveLength(1)
      orchestrator.dispose()
    }
  })

  it('reads payload content/actor provenance in commands and matches cwd on path boundaries', async () => {
    const { ctx, agents } = fakeContext()
    ;(ctx.sessionQuery as { listSessions: () => Promise<unknown[]> }).listSessions = async () => [
      {
        header: {
          id: 'sess-alpha',
          title: 'Alpha app',
          cwd: 'C:/work/alpha',
          createdAt: new Date('2026-01-03T00:00:00Z').getTime(),
        },
        live: true,
      },
      {
        header: {
          id: 'sess-alpha-v2',
          title: 'Alpha v2 sibling',
          cwd: 'C:/work/alpha-v2',
          createdAt: new Date('2026-01-04T00:00:00Z').getTime(),
        },
        live: true,
      },
    ]
    const pool = new StubPool(['alpha'])
    const orchestrator = makeOrchestrator(ctx, pool)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'list_conversations', request_id: 'r-cwd', cwd: 'C:/work/alpha' },
    })
    const listed = pool.posted.find((entry) => entry.payload['request_id'] === 'r-cwd')!
    const ids = (listed.payload['conversations'] as Array<Record<string, unknown>>).map(
      (item) => item['conversation_id'],
    )
    expect(ids).toEqual(['sess-alpha'])

    await orchestrator.handleCommand('alpha', {
      content: 'Start from StreamHub content field',
      actor: 'sprite:changgeng',
      actor_name: 'Changgeng',
      extra: { operation: 'start_local_agent', request_id: 'r-start' },
    })
    expect(agents.followups).toHaveLength(1)
    const delivered = agents.followups[0]!
    const deliveredText = (delivered['content'] as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n')
    expect(deliveredText).toContain('Start from StreamHub content field')
    expect(delivered['source']).toMatchObject({
      kind: 'coworker',
      coworkerId: 'alpha',
      actor: 'sprite:changgeng',
      actorName: 'Changgeng',
    })
    orchestrator.dispose()
  })
})

describe('ProactiveHub local persistence and Phase 1B events', () => {
  const stores: ClientMessageStore[] = []
  afterEach(() => {
    while (stores.length > 0) stores.pop()!.close()
  })

  const room = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'room-1',
    name: 'Room One',
    description: '',
    members: [
      { id: 'user', kind: 'user', role: 'owner', display_name: 'Alice' },
      { id: 'main', kind: 'main', role: 'member', display_name: 'Atlas' },
    ],
    default_unmentioned_policy: 'member_modes',
    max_auto_hops: 2,
    updated_at: '2026-01-02T00:00:00.000Z',
    kind: 'group',
    ...overrides,
  })

  const rawMessage = (
    id: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    message_id: id,
    seq: 1,
    speaker_kind: 'main',
    speaker_id: 'main',
    speaker_name: 'Atlas',
    content: `body ${id}`,
    created_at: '2026-01-02T00:00:01.000Z',
    mentions: [],
    attachments: [],
    extra: {},
    ...overrides,
  })

  it('persists messages and rehydrates a cold cache after a restart', async () => {
    const store = new ClientMessageStore(':memory:')
    stores.push(store)
    const first = new ProactiveHub({ store })
    await first.ingest('c1', {
      type: 'room.message',
      data: { room: room(), message: rawMessage('m1'), mentions: [] },
    })
    expect(store.listMessages('c1', 'room:room-1')).toHaveLength(1)
    expect(first.roomMessages('c1', 'room-1')).toHaveLength(1)

    // A new Host process starts with an empty in-memory cache but the same DB.
    const second = new ProactiveHub({ store })
    const hydrated = second.roomMessages('c1', 'room-1')
    expect(hydrated.map((message) => message.id)).toEqual(['m1'])
    expect(second.rooms('c1').map((item) => item.id)).toContain('room-1')
  })

  it('ingests every Phase 1B SSE event and updates the durable cache', async () => {
    const store = new ClientMessageStore(':memory:')
    stores.push(store)
    const hub = new ProactiveHub({ store })
    const events: HubEvent[] = []
    hub.subscribe((event) => events.push(event))

    await hub.ingest('c1', {
      type: 'room.message',
      data: { room: room(), message: rawMessage('m1'), mentions: [] },
    })
    await hub.ingest('c1', {
      type: 'room.updated',
      data: { room: room({ name: 'Renamed' }) },
    })
    await hub.ingest('c1', {
      type: 'room.message.edited',
      data: {
        room: room(),
        message: rawMessage('m1', {
          content: 'edited body',
          edited_at: '2026-01-02T01:00:00.000Z',
          edit_version: 1,
          edit_history: [
            {
              version: 1,
              content: 'edited body',
              edited_at: '2026-01-02T01:00:00.000Z',
              edited_by: 'main',
            },
          ],
        }),
      },
    })
    await hub.ingest('c1', {
      type: 'room.message.reaction',
      data: {
        room: room(),
        message: rawMessage('m1', { reactions: { '👍': ['user'] } }),
        emoji: '👍',
        actor_id: 'user',
        added: true,
      },
    })
    await hub.ingest('c1', {
      type: 'room.announcement.updated',
      data: {
        room: room({
          announcement: {
            content: 'Heads up',
            updated_by: 'user',
            updated_by_name: 'Alice',
            updated_at: '2026-01-02T02:00:00.000Z',
            version: 1,
          },
        }),
        announcement: { content: 'Heads up', version: 1 },
      },
    })
    await hub.ingest('c1', {
      type: 'room.board.updated',
      data: {
        room: room(),
        board: [{ id: 'b1', title: 'Plan', status: 'todo', content: '' }],
      },
    })
    await hub.ingest('c1', {
      type: 'room.member.changed',
      data: { room: room(), action: 'invited', member_id: 'sprite:s1' },
    })
    await hub.ingest('c1', {
      type: 'room.read_receipts',
      data: {
        room_id: 'room-1',
        cursors: [
          {
            member_id: 'main',
            owner_id: 'main',
            last_read_seq: 1,
            updated_at: '2026-01-02T03:00:00.000Z',
          },
        ],
      },
    })
    await hub.ingest('c1', {
      type: 'room.typing',
      data: {
        room_id: 'room-1',
        actor_id: 'main',
        actor_name: 'Atlas',
        active: true,
        timestamp: '2026-01-02T03:00:01.000Z',
      },
    })
    await hub.ingest('c1', {
      type: 'room.message.recalled',
      data: {
        room: room(),
        message: rawMessage('m1', {
          content: '',
          recalled_at: '2026-01-02T04:00:00.000Z',
          recalled_by: 'user',
        }),
      },
    })

    const types = events.map((event) => event.type)
    for (const expected of [
      'coworker.room.updated',
      'coworker.room.message.edited',
      'coworker.room.message.reaction',
      'coworker.room.announcement.updated',
      'coworker.room.board.updated',
      'coworker.room.member.changed',
      'coworker.room.read_receipts',
      'coworker.room.typing',
      'coworker.room.message.recalled',
    ]) {
      expect(types, expected).toContain(expected)
    }
    const stored = store.listMessages('c1', 'room:room-1')[0]!
    expect(stored.text).toBe('')
    expect(stored.recalledAt).toBe('2026-01-02T04:00:00.000Z')
    expect(hub.rooms('c1')[0]?.announcement?.['content']).toBe('Heads up')
    expect(hub.rooms('c1')[0]?.board).toHaveLength(1)

    await hub.ingest('c1', { type: 'room.deleted', data: { room_id: 'room-1' } })
    expect(store.listMessages('c1', 'room:room-1')).toHaveLength(0)
  })

  it('archives a left/kicked room locally without dropping its transcript', async () => {
    const store = new ClientMessageStore(':memory:')
    stores.push(store)
    const hub = new ProactiveHub({ store })
    const events: HubEvent[] = []
    hub.subscribe((event) => events.push(event))
    await hub.ingest('c1', {
      type: 'room.message',
      data: { room: room(), message: rawMessage('m1'), mentions: [] },
    })
    hub.archiveRoom('c1', 'room-1', 'left')
    expect(store.isArchived('c1', 'room:room-1')).toBe(true)
    expect(store.listMessages('c1', 'room:room-1')).toHaveLength(1)
    expect(events.some((event) => event.type === 'coworker.room.archived')).toBe(true)
    expect(hub.rooms('c1')[0]?.archivedReason).toBe('left')
  })
})

export type { DshStreamChunk }
