import { randomUUID } from 'node:crypto'
import {
  record,
  reviewedOperations,
  WorkbenchError,
  type CommandReview,
  type ModelSelection,
} from './contracts.js'

interface BridgeMessage {
  id: string
  role: 'user'
  content: [{ type: 'text'; text: string }]
  source: { kind: 'user' }
}
interface Agent {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly session: { deriveMessages(): readonly unknown[] }
  followup(message: BridgeMessage): void
  cancel(cause: { kind: 'user' }): void
}
interface AgentHandle {
  agent: Agent
  dispose(): Promise<void>
}
interface AgentScope {
  get(key: 'tools'):
    | {
        guard(guard: () => { reason: string }): () => void
        setExecutor(executor: {
          describe(): { schemas: [] }
          execute(): Promise<never>
        }): () => void
      }
    | undefined
}
export interface WorkbenchAgents {
  create(options: {
    sessionId: string
    meta: { cwd: string }
    agentOptions?: ModelSelection
    signal: AbortSignal
    setup(scope: AgentScope): void
  }): Promise<AgentHandle>
  get(id: string): Agent | undefined
}

interface CommandTransport {
  active: boolean
  emit(
    type:
      'desktop.command.result' | 'desktop.approval.requested' | 'desktop.server_request.resolved',
    requestId: string,
    payload: Record<string, unknown>,
  ): Promise<void>
}

type Pending = CommandReview & { requestId: string; timer: NodeJS.Timeout }
const MAX_PENDING = 8
const MAX_SESSIONS = 8
const MAX_SEEN = 1024
const REQUEST_EXPIRY = 120_000
const MAX_PROMPT = 8_000
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)

export class WorkbenchCommands {
  private readonly lifetime = new AbortController()
  private readonly pending = new Map<string, Pending>()
  private readonly sessions = new Map<string, AgentHandle>()
  private readonly seen = new Set<string>()
  private readonly tasks = new Set<Promise<void>>()
  private creating = 0
  private closing?: Promise<void>

  constructor(
    private readonly transport: CommandTransport,
    private readonly workspace: string,
    private readonly agents?: WorkbenchAgents,
    private readonly model?: ModelSelection,
  ) {}

  get reviewCount(): number {
    const now = Date.now()
    return [...this.pending.values()].filter(
      (review) => !review.ownerAccepted && review.expiresAt > now,
    ).length
  }

  get reviews(): CommandReview[] {
    const now = Date.now()
    return [...this.pending.values()]
      .filter((review) => review.expiresAt > now)
      .map(
        ({
          id,
          operation,
          prompt,
          messages,
          sessionId,
          ownerAccepted,
          peerAccepted,
          expiresAt,
        }) => ({
          id,
          operation,
          ...(prompt ? { prompt } : {}),
          ...(messages ? { messages } : {}),
          ...(sessionId ? { sessionId } : {}),
          ownerAccepted,
          peerAccepted,
          expiresAt,
        }),
      )
  }

  receive(frame: unknown): void {
    if (
      this.lifetime.signal.aborted ||
      !record(frame) ||
      frame.type !== 'chat.reply' ||
      !record(frame.extra)
    )
      return
    const fields = frame.extra
    const requestId = fields.request_id
    if (!identifier(requestId) || this.seen.has(requestId)) return
    if (this.seen.size >= MAX_SEEN) {
      this.track(this.reply(requestId, { ok: false, error: 'bridge_request_limit' }))
      return
    }
    this.seen.add(requestId)
    this.track(this.dispatch(requestId, fields, frame))
  }

  ownerDecision(id: unknown, decision: unknown): void {
    if (!identifier(id) || (decision !== 'accept' && decision !== 'decline'))
      throw new WorkbenchError('invalid_request')
    const request = this.pending.get(id)
    if (
      !request ||
      !this.transport.active ||
      this.lifetime.signal.aborted ||
      request.expiresAt <= Date.now()
    )
      throw new WorkbenchError('command_request_expired')
    if (decision === 'decline') {
      this.track(this.decline(request, 'owner_declined'))
    } else {
      request.ownerAccepted = true
      this.maybeExecute(request)
    }
  }

  close(): Promise<void> {
    this.lifetime.abort()
    this.closing ??= (async () => {
      for (const request of this.pending.values()) this.remove(request)
      await Promise.allSettled([...this.tasks])
      await Promise.allSettled([...this.sessions.values()].map((handle) => handle.dispose()))
      this.sessions.clear()
    })()
    return this.closing
  }

  private track(task: Promise<void>) {
    this.tasks.add(task)
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    )
  }

  private async dispatch(
    requestId: string,
    fields: Record<string, unknown>,
    frame: Record<string, unknown>,
  ) {
    switch (fields.operation) {
      case 'status':
        return this.reply(requestId, {
          ok: true,
          status: {
            active: true,
            scoped_sessions: this.sessions.size,
            pending_reviews: this.pending.size,
          },
        })
      case 'get_capabilities':
        return this.reply(requestId, {
          ok: true,
          capabilities: {
            actor_id: 'dsh:workbench',
            display_name: 'DSH Workbench',
            local_agents: Boolean(this.agents),
            permissions_mode: 'read-only',
            approvals_reviewer: 'coworker',
            operations: [
              'status',
              'get_capabilities',
              'list_projects',
              'list_conversations',
              ...(this.agents ? [...reviewedOperations, 'resolve_request'] : []),
            ],
          },
        })
      case 'list_projects':
        return this.reply(requestId, {
          ok: true,
          projects: [{ project_id: 'workbench', title: 'DSH Workbench' }],
        })
      case 'list_conversations': {
        const conversations = [...this.sessions.keys()]
          .filter((id) => this.liveAgent(id))
          .map((id) => ({
            conversation_id: id,
            project_id: 'workbench',
            mode: 'workbench',
            live: true,
          }))
        return this.reply(requestId, { ok: true, conversations, total: conversations.length })
      }
      case 'resolve_request':
        return this.resolvePeer(requestId, fields)
      default:
        break
    }
    const operation = reviewedOperations.find((item) => item === fields.operation)
    if (!operation || !this.agents)
      return this.reply(requestId, { ok: false, error: 'operation_unavailable' })
    const needsPrompt = operation === 'start_local_agent' || operation === 'resume_local_agent'
    const prompt = fields.prompt ?? frame.content
    if (
      needsPrompt &&
      (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT)
    ) {
      return this.reply(requestId, { ok: false, error: 'invalid_prompt' })
    }
    const sessionId = fields.session_id ?? fields.conversation_id ?? frame.conversation_id
    const agent = identifier(sessionId) ? this.liveAgent(sessionId) : undefined
    if (operation !== 'start_local_agent' && !agent) {
      return this.reply(requestId, { ok: false, error: 'session_not_bound' })
    }
    if (this.pending.size >= MAX_PENDING)
      return this.reply(requestId, { ok: false, error: 'bridge_busy' })
    const messages =
      operation === 'read_conversation' && agent
        ? safeConversation(agent.session.deriveMessages())
        : undefined
    const id = randomUUID()
    const expiresAt = Date.now() + REQUEST_EXPIRY
    const timer = setTimeout(() => {
      const item = this.pending.get(id)
      if (item) this.track(this.decline(item, 'request_expired'))
    }, REQUEST_EXPIRY)
    timer.unref()
    const item: Pending = {
      id,
      timer,
      requestId,
      operation,
      ownerAccepted: false,
      peerAccepted: false,
      expiresAt,
      ...(needsPrompt && typeof prompt === 'string' ? { prompt } : {}),
      ...(messages ? { messages } : {}),
      ...(operation !== 'start_local_agent' && typeof sessionId === 'string' ? { sessionId } : {}),
    }
    this.pending.set(id, item)
    try {
      await this.transport.emit('desktop.approval.requested', id, {
        request_id_field: 'approval_id',
        approval_id: id,
        actor_id: 'dsh:workbench',
        tool_name: operation,
        input: { operation, ...(item.sessionId ? { session_id: item.sessionId } : {}) },
        permissions_mode: 'read-only',
        approvals_reviewer: 'coworker',
      })
    } catch {
      if (this.pending.get(id) === item) await this.decline(item, 'review_delivery_failed')
    }
  }

  private async resolvePeer(requestId: string, fields: Record<string, unknown>) {
    const id = fields.approval_id
    const item = identifier(id) ? this.pending.get(id) : undefined
    const decision = fields.decision
    if (
      !item ||
      item.expiresAt <= Date.now() ||
      (decision !== 'accept' && decision !== 'decline') ||
      item.peerAccepted
    ) {
      return this.reply(requestId, { ok: false, error: 'no_pending_review' })
    }
    if (decision === 'accept') {
      item.peerAccepted = true
      this.maybeExecute(item)
    } else {
      this.track(this.decline(item, 'peer_declined'))
    }
    await this.reply(requestId, { ok: true, decision })
  }

  private maybeExecute(item: Pending) {
    if (!item.ownerAccepted || !item.peerAccepted || this.pending.get(item.id) !== item) return
    this.remove(item)
    this.track(this.execute(item))
  }

  private async decline(item: Pending, error: string) {
    this.remove(item)
    await this.reply(item.requestId, { ok: false, error })
  }

  private remove(item: Pending) {
    clearTimeout(item.timer)
    this.pending.delete(item.id)
  }

  private liveAgent(id: string): Agent | undefined {
    const ours = this.sessions.get(id)?.agent
    return ours && this.agents?.get(id) === ours ? ours : undefined
  }

  private async execute(item: Pending) {
    const signal = this.lifetime.signal
    let result: Record<string, unknown>
    try {
      signal.throwIfAborted()
      const agent = item.sessionId ? this.liveAgent(item.sessionId) : undefined
      if (item.operation === 'start_local_agent' && item.prompt) {
        result = await this.start(item.prompt, signal)
      } else if (!agent || !item.sessionId) {
        result = { ok: false, error: 'session_not_bound' }
      } else if (item.operation === 'read_conversation') {
        result = {
          ok: true,
          conversation_id: agent.id,
          live: true,
          project_id: 'workbench',
          messages: item.messages ?? [],
        }
      } else if (item.operation === 'cancel_local_agent') {
        agent.cancel({ kind: 'user' })
        result = { ok: true, cancelled: true, session_id: agent.id }
      } else if (
        item.operation === 'resume_local_agent' &&
        item.prompt &&
        agent.status === 'idle'
      ) {
        this.followup(agent, item.prompt)
        result = { ok: true, resumed: true, live_reused: true, session_id: agent.id }
      } else {
        result = { ok: false, error: 'session_busy' }
      }
    } catch {
      result = { ok: false, error: 'operation_failed' }
    }
    if (signal.aborted) return
    await this.transport
      .emit('desktop.server_request.resolved', item.id, {
        approval_id: item.id,
        decision: 'accept',
      })
      .catch(() => undefined)
    await this.reply(item.requestId, result)
  }

  private async start(prompt: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.agents || this.sessions.size + this.creating >= MAX_SESSIONS)
      return { ok: false, error: 'session_limit' }
    const sessionId = randomUUID()
    this.creating++
    try {
      let protectedScope = false
      const handle = await this.agents.create({
        sessionId,
        meta: { cwd: this.workspace },
        agentOptions: this.model,
        signal,
        setup(scope) {
          const tools = scope.get('tools')
          if (!tools) throw new Error('tools_unavailable')
          tools.guard(() => ({ reason: 'workbench_tools_disabled' }))
          tools.setExecutor({
            describe: () => ({ schemas: [] }),
            async execute() {
              throw new Error('workbench_tools_disabled')
            },
          })
          protectedScope = true
        },
      })
      try {
        signal.throwIfAborted()
        if (
          !protectedScope ||
          handle.agent.id !== sessionId ||
          this.agents.get(sessionId) !== handle.agent
        )
          throw new Error('session_not_bound')
        this.followup(handle.agent, prompt)
        this.sessions.set(sessionId, handle)
      } catch (error) {
        await handle.dispose()
        throw error
      }
      return { ok: true, created: true, session_id: sessionId }
    } finally {
      this.creating--
    }
  }

  private followup(agent: Agent, prompt: string) {
    this.lifetime.signal.throwIfAborted()
    agent.followup({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }],
    })
  }

  private reply(requestId: string, payload: Record<string, unknown>) {
    return this.transport
      .emit('desktop.command.result', requestId, { request_id: requestId, ...payload })
      .catch(() => undefined)
  }
}

function safeConversation(messages: readonly unknown[]): NonNullable<CommandReview['messages']> {
  return messages.slice(-12).flatMap((message) => {
    if (
      !record(message) ||
      (message.role !== 'user' && message.role !== 'assistant') ||
      !Array.isArray(message.content)
    )
      return []
    const text = message.content
      .filter(
        (part: unknown) => record(part) && part.type === 'text' && typeof part.text === 'string',
      )
      .map((part: { text: string }) => part.text)
      .join('\n')
      .slice(0, 2_000)
    return text ? [{ role: message.role, text }] : []
  })
}
