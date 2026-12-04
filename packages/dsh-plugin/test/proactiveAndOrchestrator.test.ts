import { afterEach, describe, expect, it, vi } from 'vitest'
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
  }
}

class StubPool {
  readonly posted: Array<{ id: string; type: string; payload: Record<string, unknown> }> = []
  readonly sent: Array<{ id: string; channelId: string; text: string }> = []
  readonly statuses = new Map<string, CoworkerConnectionStatus>()
  readonly online = true

  constructor(ids: readonly string[]) {
    for (const id of ids) this.statuses.set(id, status(id, this.online))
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
  ): Promise<void> {
    this.posted.push({ id, type, payload })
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
  }
  const presetRows: DshAgentPresetRow[] = (options.presets ?? ['standard', 'cordis']).map(
    (id, index) => ({ id, name: id, isDefault: index === 0, description: `${id} preset` }),
  )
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
      listSessions: async () => [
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
      ],
    },
  }
  const ctx = ctxObject as unknown as DshContext
  services['tools'] = ctxObject.tools
  services['agents'] = ctxObject.agents
  services['agentPresets'] = ctxObject.agentPresets
  services['subagents'] = ctxObject.subagents
  services['sessions'] = ctxObject.sessions
  services['sessionQuery'] = ctxObject.sessionQuery
  return { ctx, listeners, tools, agents, presets: { list: presetRows } }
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
    ],
    exposeAgents: { presets: null, subagents: null, allowLocalAgents: true },
    ...overrides,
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
    // The server lists every member for `@all`, including the human seat.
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

describe('agent orchestrator', () => {
  it('publishes snapshots with capabilities and deduplicates them', async () => {
    const { ctx } = fakeContext({
      presets: ['standard', 'ptc', 'cordis'],
      subagents: ['codex', 'claude-code'],
    })
    const pool = new StubPool(['alpha'])
    const hub = new ProactiveHub()
    const config = normalizeConfig(rawConfig())
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config,
      pool: pool as unknown as ConnectionPool,
      hub,
    })
    await orchestrator.publishSnapshots(true)
    expect(pool.posted).toHaveLength(1)
    const snapshot = pool.posted[0]!.payload
    expect(snapshot['client_kind']).toBe('dsh')
    expect(snapshot['actor_id']).toBe('standard')
    expect(snapshot['display_label']).toBe('Test DSH')
    const capabilities = snapshot['capabilities'] as Record<string, unknown>
    expect(capabilities['presets']).toEqual(['standard', 'ptc', 'cordis'])
    expect(capabilities['subagents']).toEqual(['codex', 'claude-code'])
    expect(capabilities['session_routing']).toEqual(['list', 'continue', 'new'])
    const projects = snapshot['projects'] as Array<Record<string, unknown>>
    expect(projects).toHaveLength(2)
    const recent = projects[0]?.['recent_conversations'] as Array<Record<string, unknown>>
    expect(recent[0]?.['conversation_id']).toBe('session-1')
    expect(recent[0]?.['title']).toBe('Real session title')
    expect(recent[0]?.['live']).toBe(true)

    await orchestrator.publishSnapshots(false)
    expect(pool.posted).toHaveLength(1)
    await orchestrator.publishSnapshots(true)
    expect(pool.posted).toHaveLength(2)
    orchestrator.dispose()
  })

  it('lists and continues local agents, then answers list_conversations', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const config = normalizeConfig(rawConfig())
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config,
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'start_local_agent',
        request_id: 'r-create',
        preset: 'cordis',
        prompt: 'Do the thing',
      },
    })
    const createResult = pool.posted.find(
      (entry) =>
        entry.type === 'desktop.command.result' && entry.payload['request_id'] === 'r-create',
    )
    expect(createResult?.payload['ok']).toBe(true)
    expect(typeof createResult?.payload['session_id']).toBe('string')
    expect(agents.followups).toHaveLength(1)
    expect(agents.created[0]?.['meta']).toMatchObject({ agentPreset: 'cordis' })

    const sessionId = String(createResult?.payload['session_id'])
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'resume_local_agent',
        request_id: 'r-resume',
        session_id: sessionId,
        prompt: 'Continue',
      },
    })
    const resumeResult = pool.posted.find(
      (entry) =>
        entry.type === 'desktop.command.result' && entry.payload['request_id'] === 'r-resume',
    )
    expect(resumeResult?.payload['live_reused']).toBe(true)
    expect(agents.resumed).toHaveLength(0)
    expect(agents.followups).toHaveLength(2)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'list_conversations', request_id: 'r-list', filter: { limit: 1 } },
    })
    const listResult = pool.posted.find(
      (entry) =>
        entry.type === 'desktop.command.result' && entry.payload['request_id'] === 'r-list',
    )
    const conversations = listResult?.payload['conversations'] as Array<Record<string, unknown>>
    expect(conversations).toHaveLength(1)
    expect(conversations[0]?.['conversation_id']).toBe('session-1')
    expect(conversations[0]?.['title']).toBe('Real session title')
    orchestrator.dispose()
  })

  it('uses the teammate default agent preset when a command omits one', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig({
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
      }),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'start_local_agent', request_id: 'r-default-preset', prompt: 'Go' },
    })
    expect(agents.created[0]?.['meta']).toMatchObject({ agentPreset: 'cordis' })
    const result = pool.posted.find(
      (entry) =>
        entry.type === 'desktop.command.result' &&
        entry.payload['request_id'] === 'r-default-preset',
    )
    expect(result?.payload['preset']).toBe('cordis')
    orchestrator.dispose()
  })

  it('registers list_coworkers and send_to_coworker tools', async () => {
    const { ctx, tools } = fakeContext()
    const pool = new StubPool(['alpha'])
    const config = normalizeConfig(rawConfig())
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config,
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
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
    expect(pool.sent[0]?.text).toBe('Hello')
    orchestrator.dispose()
  })

  it('waits for a reply when send_to_coworker requests one', async () => {
    const { ctx, tools } = fakeContext()
    const pool = new StubPool(['alpha'])
    const config = normalizeConfig(rawConfig())
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config,
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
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
    const config = normalizeConfig(rawConfig())
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config,
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
      approvalTimeoutMs: 1_000,
    })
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
    const config = normalizeConfig(rawConfig())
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
    const timeout = new CoworkerAgentOrchestrator({
      ctx,
      config,
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
      approvalTimeoutMs: 20,
    })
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
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig(rawConfig()),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
      approvalTimeoutMs: 1_000,
    })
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

  it('uses exactly one write path when bridging proactive messages', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const followupOrchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig({
        ...rawConfig(),
        proactiveBridge: { mode: 'followup', sessionId: 'bridge-session' },
      }),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    const agent = fakeAgent('bridge-session', agents)
    agents.agents.set('bridge-session', agent)
    await followupOrchestrator.handleIncomingMessage({
      id: 'm1',
      coworkerId: 'alpha',
      channelId: 'main',
      actor: 'main',
      text: 'Proactive hello',
      attachments: [],
      extra: {},
      timestamp: new Date().toISOString(),
      fromUser: false,
    })
    expect(agents.followups).toHaveLength(1)
    expect(agents.appended).toHaveLength(0)
    followupOrchestrator.dispose()

    const noticeOrchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig({
        ...rawConfig(),
        proactiveBridge: { mode: 'notice', sessionId: 'bridge-session' },
      }),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    await noticeOrchestrator.handleIncomingMessage({
      id: 'm2',
      coworkerId: 'alpha',
      channelId: 'main',
      actor: 'main',
      text: 'Notice hello',
      attachments: [],
      extra: {},
      timestamp: new Date().toISOString(),
      fromUser: false,
    })
    expect(agents.followups).toHaveLength(1)
    expect(agents.appended).toHaveLength(1)
    noticeOrchestrator.dispose()
  })

  it('continues live sessions, resumes cold sessions, and starts new ones on command', async () => {
    const { ctx, agents } = fakeContext()
    const pool = new StubPool(['alpha'])
    const orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: normalizeConfig(rawConfig()),
      pool: pool as unknown as ConnectionPool,
      hub: new ProactiveHub(),
    })
    const result = (requestId: string): Record<string, unknown> =>
      pool.posted.find(
        (entry) =>
          entry.type === 'desktop.command.result' && entry.payload['request_id'] === requestId,
      )?.payload ?? {}

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'start_local_agent', request_id: 'r-new', prompt: 'Start' },
    })
    const liveSession = String(result('r-new')['session_id'])
    expect(result('r-new')['created']).toBe(true)

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'resume_local_agent',
        request_id: 'r-live',
        session_id: liveSession,
        prompt: 'Continue live',
      },
    })
    expect(result('r-live')).toMatchObject({ resumed: true, live_reused: true })
    expect(agents.resumed).toHaveLength(0)
    expect(agents.followups).toHaveLength(2)

    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'continue_local_agent',
        request_id: 'r-cold',
        conversation_id: 'cold-session',
        prompt: 'Continue cold',
        mode: 'notice',
      },
    })
    expect(result('r-cold')).toMatchObject({ resumed: true, live_reused: false })
    expect(agents.resumed[0]).toMatchObject({ resumeSessionId: 'cold-session' })
    expect(agents.followups).toHaveLength(2)
    expect(agents.appended).toHaveLength(1)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'new_local_agent', request_id: 'r-brand-new', prompt: 'Fresh' },
    })
    expect(result('r-brand-new')['created']).toBe(true)
    expect(result('r-brand-new')['session_id']).not.toBe(liveSession)

    const createdBeforeAssign = agents.created.length
    await orchestrator.handleCommand('alpha', {
      extra: {
        operation: 'assign_local_agent',
        request_id: 'r-assign-existing',
        session_id: liveSession,
        prompt: 'Assign existing',
      },
    })
    expect(result('r-assign-existing')).toMatchObject({ resumed: true, live_reused: true })
    expect(agents.created).toHaveLength(createdBeforeAssign)

    await orchestrator.handleCommand('alpha', {
      extra: { operation: 'assign_local_agent', request_id: 'r-assign-new', prompt: 'Assign new' },
    })
    expect(result('r-assign-new')['created']).toBe(true)
    expect(agents.created).toHaveLength(createdBeforeAssign + 1)
    orchestrator.dispose()
  })

  it('routes proactive messages by targetMode and message.extra overrides', async () => {
    const makeMessage = (id: string, extra: Record<string, unknown> = {}): ProactiveMessage => ({
      id,
      coworkerId: 'alpha',
      channelId: 'main',
      actor: 'main',
      text: `Bridge ${id}`,
      attachments: [],
      extra,
      timestamp: new Date().toISOString(),
      fromUser: false,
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
      expect(agents.resumed[0]).toMatchObject({ resumeSessionId: 'session-1' })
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
})

export type { DshStreamChunk }
