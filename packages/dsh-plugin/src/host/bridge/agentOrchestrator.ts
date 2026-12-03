import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type {
  ApprovalOutcome,
  ApprovalRequest,
  DshAgentPresets,
  DshAgents,
  DshAgentPresetRow,
  DshContext,
  DshSessionQuery,
  DshSessionRecord,
  DshSession,
  DshSubagents,
  DshToolDefinition,
  DshTools,
  UserQuestionAnswer,
  UserQuestionRequest,
} from '../dsh/types.js'
import { serviceOf } from '../dsh/service.js'
import type { CoworkerPluginConfig, ProactiveBridgeMode } from '../config.js'
import type { ConnectionPool, CoworkerConnectionStatus } from './connectionPool.js'
import type { ProactiveHub, ProactiveMessage } from './proactiveHub.js'

const SNAPSHOT_HEARTBEAT_MS = 5 * 60_000
const SNAPSHOT_INTERVAL_MS = 60_000
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000
const DEFAULT_REPLY_TIMEOUT_MS = 2 * 60_000
const KNOWN_SUBAGENTS = ['codex', 'claude-code', 'claude', 'spawn', 'fork', 'acp'] as const

export interface ConversationSummary {
  readonly conversation_id: string
  readonly title: string
  readonly mode: string
  readonly updated_at: string
  readonly project_id: string
  readonly path?: string
  readonly live: boolean
}

export interface OrchestratorOptions {
  readonly ctx: DshContext
  config: CoworkerPluginConfig
  readonly pool: ConnectionPool
  readonly hub: ProactiveHub
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
  readonly now?: () => Date
  readonly approvalTimeoutMs?: number
  readonly replyTimeoutMs?: number
}

interface PendingApproval {
  readonly resolve: (outcome: ApprovalOutcome) => void
  readonly timer: NodeJS.Timeout
  readonly coworkerId: string
}

interface PendingQuestion {
  readonly request: UserQuestionRequest
  readonly resolve: (answer: UserQuestionAnswer) => void
  readonly timer: NodeJS.Timeout
  readonly coworkerId: string
}

interface ReplyWaiter {
  readonly coworkerId: string
  readonly resolve: (message: ProactiveMessage) => void
  readonly timer: NodeJS.Timeout
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function textBlocks(textValue: string, quote?: string): Array<{ type: 'text'; text: string }> {
  const blocks: Array<{ type: 'text'; text: string }> = []
  if (quote) blocks.push({ type: 'text', text: `> ${quote.replace(/\n/g, '\n> ')}` })
  if (textValue) blocks.push({ type: 'text', text: textValue })
  return blocks
}

function userMessageFromCoworker(
  message: ProactiveMessage,
  coworkerName: string,
): {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: string; [key: string]: unknown }
} {
  return {
    id: randomUUID(),
    role: 'user',
    content: textBlocks(message.text),
    source: {
      kind: 'coworker',
      coworkerId: message.coworkerId,
      coworkerName,
      actor: message.actor,
      actorName: message.actorName ?? message.actor,
      channelId: message.channelId,
    },
  }
}

/**
 * Local-agent side of the DSH partner protocol: snapshots, commands,
 * `list_coworkers` / `send_to_coworker`, proactive bridging, and approval
 * review delegation with fail-closed timeouts.
 */
export class CoworkerAgentOrchestrator {
  private readonly options: OrchestratorOptions
  private readonly now: () => Date
  private readonly approvalWaiters = new Map<string, PendingApproval>()
  private readonly questionWaiters = new Map<string, PendingQuestion>()
  private readonly replyWaiters = new Set<ReplyWaiter>()
  private readonly subagentNames = new Set<string>()
  private snapshotTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private lastSnapshot = ''
  private lastPublishedAt = 0
  private disposed = false
  private readonly disposers: Array<() => void> = []

  constructor(options: OrchestratorOptions) {
    this.options = options
    this.now = options.now ?? (() => new Date())
    for (const name of KNOWN_SUBAGENTS) {
      if (serviceOf<DshSubagents>(options.ctx, 'subagents')?.getProvider(name)) {
        this.subagentNames.add(name)
      }
    }
  }

  /** Adopt freshly saved settings without recreating the orchestrator. */
  applyConfig(config: CoworkerPluginConfig): void {
    this.options.config = config
  }

  /** Register local approval and user-question waterfalls. */
  attachHooks(): void {
    const ctx = this.options.ctx
    this.disposers.push(
      ctx.on('approval/request', async (request, next) => this.onApproval(request, next)),
    )
    this.disposers.push(
      ctx.on('user-questions/request', async (request, next) => this.onQuestion(request, next)),
    )
    this.disposers.push(
      ctx.on('subagent/provider-added', ((provider: unknown) => {
        const name = text(record(provider)['name'])
        if (name) this.subagentNames.add(name)
      }) as never),
    )
    this.disposers.push(
      ctx.on('subagent/provider-removed', ((name: unknown) => {
        if (typeof name === 'string') this.subagentNames.delete(name)
      }) as never),
    )
  }

  /** Register `list_coworkers` and `send_to_coworker` on the Host tool registry. */
  registerTools(toolsOverride?: DshTools): void {
    const tools = toolsOverride ?? serviceOf<DshTools>(this.options.ctx, 'tools')
    if (!tools) return
    const listTool: DshToolDefinition = {
      name: 'list_coworkers',
      description:
        'List the configured Coworker teammates and their availability. Use a teammate id with send_to_coworker.',
      parameters: {
        type: 'object',
        properties: {
          includeOffline: {
            type: 'boolean',
            description: 'Include configured teammates that are not currently reachable.',
            default: false,
          },
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            coworkers: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  mode: { type: 'string' },
                  online: { type: 'boolean' },
                  status: { type: 'string' },
                  actorId: { type: 'string' },
                  permissionsMode: { type: 'string' },
                  approvalsReviewer: { type: 'string' },
                },
              },
            },
          },
          required: ['coworkers'],
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      isConcurrencySafe: () => true,
      execute: async (args) => {
        const includeOffline = record(args)['includeOffline'] === true
        const coworkers = this.options.pool
          .list()
          .filter((item) => includeOffline || item.online)
          .map((item) => this.toolRow(item))
        return { coworkers }
      },
    }
    const sendTool: DshToolDefinition = {
      name: 'send_to_coworker',
      description:
        'Send a message to one Coworker teammate. A normal assistant answer stays local; only this explicit tool call reaches the teammate.',
      parameters: {
        type: 'object',
        properties: {
          coworker: {
            type: 'string',
            description: 'Teammate id from list_coworkers.',
          },
          message: {
            type: 'string',
            description: 'Message text to deliver.',
          },
          awaitReply: {
            type: 'boolean',
            description: 'Wait for the next reply before returning.',
            default: false,
          },
        },
        required: ['coworker', 'message'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            delivered: { type: 'boolean' },
            messageId: { type: 'string' },
            reply: { type: 'string' },
            timedOut: { type: 'boolean' },
          },
          required: ['delivered'],
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        const input = record(args)
        const coworkerId = text(input['coworker']).trim()
        const messageText = text(input['message'])
        if (!coworkerId) throw new Error('coworker is required')
        if (!messageText.trim()) throw new Error('message is required')
        const sent = await this.options.pool.sendText(coworkerId, {
          text: messageText,
          channelId: 'main',
        })
        const result: Record<string, unknown> = { delivered: true, messageId: sent.id }
        if (input['awaitReply'] === true) {
          const reply = await this.waitForReply(coworkerId, exec.signal, this.replyTimeoutMs())
          if (reply) result['reply'] = reply.text
          else result['timedOut'] = true
        }
        return result
      },
    }
    this.disposers.push(tools.register(listTool))
    this.disposers.push(tools.register(sendTool))
  }

  private toolRow(item: CoworkerConnectionStatus): Record<string, unknown> {
    return {
      id: item.id,
      name: item.displayName,
      mode: item.mode,
      online: item.online,
      status: item.status,
      actorId: item.actorId,
      permissionsMode: item.permissionsMode,
      approvalsReviewer: item.approvalsReviewer,
    }
  }

  private replyTimeoutMs(): number {
    return this.options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS
  }

  private waitForReply(
    coworkerId: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<ProactiveMessage | null> {
    return new Promise<ProactiveMessage | null>((resolve) => {
      const waiter: ReplyWaiter = {
        coworkerId,
        resolve: (message) => {
          cleanup()
          resolve(message)
        },
        timer: setTimeout(() => {
          cleanup()
          resolve(null)
        }, timeoutMs),
        ...(signal ? { signal } : {}),
      }
      const cleanup = (): void => {
        clearTimeout(waiter.timer)
        signal?.removeEventListener('abort', onAbort)
        this.replyWaiters.delete(waiter)
      }
      const onAbort = (): void => {
        cleanup()
        resolve(null)
      }
      waiter.timer.unref?.()
      if (signal) {
        if (signal.aborted) {
          cleanup()
          resolve(null)
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.replyWaiters.add(waiter)
    })
  }

  /** Called for every teammate-initiated message by the plugin's hub wiring. */
  async handleIncomingMessage(message: ProactiveMessage): Promise<void> {
    for (const waiter of [...this.replyWaiters]) {
      if (waiter.coworkerId !== message.coworkerId) continue
      waiter.resolve(message)
    }
    if (message.fromUser) return
    await this.bridgeToSession(message)
  }

  private async bridgeToSession(message: ProactiveMessage): Promise<void> {
    const bridge = this.options.config.proactiveBridge
    if (bridge.mode === 'none') return
    const agents = serviceOf<DshAgents>(this.options.ctx, 'agents')
    if (!agents) return
    const sessionId = bridge.sessionId
    if (!sessionId) return
    const agent = agents.get(sessionId)
    if (!agent) {
      this.options.logger?.warn(`proactive bridge target session ${sessionId} is not live`)
      return
    }
    const displayName =
      this.options.config.coworkers.find((item) => item.id === message.coworkerId)?.displayName ??
      message.coworkerId
    const userMessage = userMessageFromCoworker(message, displayName)
    try {
      if (bridge.mode === 'followup') {
        agent.followup(userMessage as never)
      } else if (agent.session) {
        agent.session.append('user/message', userMessage as never, { surfaceOp: 'append' })
      }
    } catch (error) {
      this.options.logger?.warn(
        `proactive bridge failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** Resolve a pending teammate approval or question and acknowledge the command. */
  handleCommand(coworkerId: string, payloadValue: unknown): Promise<void> {
    const payload = record(payloadValue)
    const extra = record(payload['extra'])
    const operation = text(extra['operation'])
    const requestId =
      text(extra['request_id']) || text(payload['request_id']) || text(extra['server_request_id'])
    return this.dispatchCommand(coworkerId, operation, payload, extra, requestId)
  }

  private async dispatchCommand(
    coworkerId: string,
    operation: string,
    payload: Record<string, unknown>,
    extra: Record<string, unknown>,
    requestId: string,
  ): Promise<void> {
    try {
      if (operation === 'list_conversations') {
        const filter = record(extra['filter'])
        const limit = Number(filter['limit'] ?? extra['limit'] ?? 50)
        const conversations = await this.listConversations(Number.isFinite(limit) ? limit : 50)
        await this.replyCommand(coworkerId, requestId, {
          ok: true,
          conversations,
        })
        return
      }
      if (operation === 'start_local_agent' || operation === 'assign_local_agent') {
        const result = await this.createLocalAgent(coworkerId, {
          preset: text(extra['preset']) || undefined,
          cwd: text(extra['cwd']) || undefined,
          model: text(extra['model']) || undefined,
          prompt: text(extra['prompt']) || text(payload['message']),
        })
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (operation === 'resume_local_agent') {
        const result = await this.resumeLocalAgent({
          sessionId: text(extra['session_id']),
          prompt: text(extra['prompt']) || text(payload['message']),
        })
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (operation === 'resolve_request') {
        const resolved = this.resolveRequest(extra, requestId)
        await this.replyCommand(coworkerId, requestId, { ok: resolved.ok, ...resolved })
        if (resolved.ok) {
          await this.options.pool.postDesktopEvent(
            coworkerId,
            'desktop.server_request.resolved',
            {
              request_id: requestId,
              ...resolved,
            },
            text(payload['conversation_id']) || undefined,
          )
        }
        return
      }
      if (operation === 'cancel_local_agent') {
        const agentId = text(extra['session_id'])
        const agent = agentId
          ? serviceOf<DshAgents>(this.options.ctx, 'agents')?.get(agentId)
          : undefined
        if (agent && 'cancel' in agent) {
          const cancel = (agent as unknown as { cancel?: (cause: string) => void }).cancel
          cancel?.call(agent, 'user-cancel')
        }
        await this.replyCommand(coworkerId, requestId, { ok: true })
        return
      }
      if (operation === 'ping' || operation === 'status') {
        await this.replyCommand(coworkerId, requestId, {
          ok: true,
          status: this.options.pool.statusOf(coworkerId),
        })
        return
      }
      await this.replyCommand(coworkerId, requestId, {
        ok: false,
        error: `unsupported operation: ${operation}`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.logger?.warn(`coworker command ${operation} failed: ${message}`)
      await this.replyCommand(coworkerId, requestId, { ok: false, error: message }).catch(() => {})
    }
  }

  private async replyCommand(
    coworkerId: string,
    requestId: string,
    result: Record<string, unknown>,
  ): Promise<void> {
    await this.options.pool.postDesktopEvent(coworkerId, 'desktop.command.result', {
      request_id: requestId,
      ...result,
    })
  }

  private resolveRequest(
    extra: Record<string, unknown>,
    requestId: string,
  ): Record<string, unknown> {
    const id =
      text(extra['server_request_id']) ||
      text(extra['approval_request_id']) ||
      text(extra['user_input_request_id']) ||
      requestId
    const decision = text(extra['decision'])
    if (this.approvalWaiters.has(id)) {
      const pending = this.approvalWaiters.get(id)!
      clearTimeout(pending.timer)
      this.approvalWaiters.delete(id)
      const approved = decision === 'accept' || decision === 'approved'
      pending.resolve(approved ? 'allowed-once' : 'rejected')
      return { ok: true, request_id: id, decision: approved ? 'accept' : 'decline' }
    }
    if (this.questionWaiters.has(id)) {
      const pending = this.questionWaiters.get(id)!
      const answer = this.answerFromExtra(extra, pending.request)
      clearTimeout(pending.timer)
      this.questionWaiters.delete(id)
      pending.resolve(answer)
      return { ok: true, request_id: id, answered: true }
    }
    const response = record(extra['response'])
    if (Object.keys(response).length > 0) {
      return { ok: true, request_id: id, response }
    }
    return { ok: false, request_id: id, error: 'unknown or already resolved request' }
  }

  private answerFromExtra(
    extra: Record<string, unknown>,
    request: UserQuestionRequest,
  ): UserQuestionAnswer {
    const raw = extra['answers'] ?? record(extra['response'])['answers']
    if (Array.isArray(raw)) {
      const answers = raw
        .filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object',
        )
        .map((item) => ({
          id: text(item['id']),
          selected: Array.isArray(item['selected']) ? item['selected'].map(String) : [],
          ...(typeof item['custom'] === 'string' ? { custom: item['custom'] } : {}),
        }))
        .filter((item) => item.id)
      return { answers }
    }
    const mapping = record(raw)
    return {
      answers: request.questions.map((question) => {
        const value = mapping[question.id] ?? mapping[question.question] ?? []
        const selected = Array.isArray(value)
          ? value.map(String)
          : typeof value === 'string'
            ? [value]
            : isAnswersObject(value)
              ? value['answers'].map(String)
              : []
        return { id: question.id, selected }
      }),
    }
  }

  private async onApproval(
    request: ApprovalRequest,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const reviewer = this.reviewerSelection()
    if (reviewer === null) return next()
    if (reviewer === 'reject') return 'rejected'
    const coworkerId = reviewer
    const requestId = `dsh_approval_${randomUUID()}`
    const timeoutMs = this.options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    const wait = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.approvalWaiters.delete(requestId)
        resolve('rejected')
      }, timeoutMs)
      timer.unref?.()
      this.approvalWaiters.set(requestId, { resolve, timer, coworkerId })
    })
    try {
      await this.options.pool.postDesktopEvent(
        coworkerId,
        'desktop.approval.requested',
        {
          actor_id: this.options.config.actorId,
          actor_label: this.options.config.displayName,
          request_id: requestId,
          request_id_field: 'request_id',
          tool_name: request.toolName,
          input: {
            tool_name: request.toolName,
            call_id: request.callId ?? null,
            reason: request.reason ?? null,
          },
          status: 'pending',
        },
        request.agent?.id,
      )
    } catch (error) {
      const pending = this.approvalWaiters.get(requestId)
      if (pending) {
        clearTimeout(pending.timer)
        this.approvalWaiters.delete(requestId)
      }
      this.options.logger?.warn(
        `approval forwarding failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return 'rejected'
    }
    request.signal?.addEventListener(
      'abort',
      () => {
        const pending = this.approvalWaiters.get(requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.approvalWaiters.delete(requestId)
        pending.resolve('cancelled')
      },
      { once: true },
    )
    return wait
  }

  private async onQuestion(
    request: UserQuestionRequest,
    next: () => Promise<UserQuestionAnswer>,
  ): Promise<UserQuestionAnswer> {
    const reviewer = this.reviewerSelection()
    if (reviewer === null) return next()
    if (reviewer === 'reject') {
      return { answers: request.questions.map((question) => ({ id: question.id, selected: [] })) }
    }
    const coworkerId = reviewer
    const requestId = `dsh_question_${randomUUID()}`
    const timeoutMs = this.options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    const wait = new Promise<UserQuestionAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.questionWaiters.delete(requestId)
        resolve({
          answers: request.questions.map((question) => ({ id: question.id, selected: [] })),
        })
      }, timeoutMs)
      timer.unref?.()
      this.questionWaiters.set(requestId, { request, resolve, timer, coworkerId })
    })
    try {
      await this.options.pool.postDesktopEvent(
        coworkerId,
        'desktop.user_input.requested',
        {
          actor_id: this.options.config.actorId,
          actor_label: this.options.config.displayName,
          request_id: requestId,
          request_id_field: 'request_id',
          questions: request.questions.map((question) => ({
            id: question.id,
            question: question.question,
            ...(question.header ? { header: question.header } : {}),
            ...(question.detail ? { detail: question.detail } : {}),
            ...(question.options ? { options: question.options } : {}),
            ...(question.multiSelect ? { multiSelect: true } : {}),
          })),
          status: 'pending',
        },
        request.wait?.callId,
      )
    } catch (error) {
      const pending = this.questionWaiters.get(requestId)
      if (pending) {
        clearTimeout(pending.timer)
        this.questionWaiters.delete(requestId)
      }
      this.options.logger?.warn(
        `user question forwarding failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return { answers: request.questions.map((question) => ({ id: question.id, selected: [] })) }
    }
    return wait
  }

  private reviewerSelection(): 'reject' | null | string {
    const candidates = this.options.config.coworkers.filter((item) => item.enabled)
    const reviewer = candidates.find((item) => item.approvalsReviewer === 'coworker')
    const deny = candidates.find((item) => item.permissionsMode === 'deny')
    if (deny && !reviewer) return 'reject'
    if (!reviewer) return null
    if (reviewer.permissionsMode === 'deny') return 'reject'
    const online = this.options.pool.statusOf(reviewer.id)?.online === true
    return online ? reviewer.id : 'reject'
  }

  async listConversations(limit = 50): Promise<readonly ConversationSummary[]> {
    const ctx = this.options.ctx
    const records: DshSessionRecord[] = []
    const sessionQuery = serviceOf<DshSessionQuery>(ctx, 'sessionQuery')
    const sessions = serviceOf<{ list(): DshSession[]; get(id: string): DshSession | undefined }>(
      ctx,
      'sessions',
    )
    try {
      if (sessionQuery) records.push(...(await sessionQuery.listSessions()))
    } catch {
      // Fall through to the live registry.
    }
    if (records.length === 0 && sessions) {
      for (const session of sessions.list()) records.push({ header: session.header, live: true })
    }
    if (records.length === 0) return []
    const sorted = [...records].sort(
      (left, right) => (right.header.createdAt ?? 0) - (left.header.createdAt ?? 0),
    )
    return sorted.slice(0, Math.max(1, limit)).map((recordItem) => {
      const header = recordItem.header
      const cwd = header.cwd ?? ''
      const projectId = cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) || cwd : 'conversations'
      const createdAt = header.createdAt ?? this.now().getTime()
      return {
        conversation_id: header.id,
        title: `${projectId} · ${header.id.slice(0, 8)}`,
        mode: header.agentPreset ?? 'default',
        updated_at: new Date(createdAt).toISOString(),
        project_id: projectId,
        ...(cwd ? { path: cwd } : {}),
        live: recordItem.live === true || sessions?.get(header.id) !== undefined,
      }
    })
  }

  private async createLocalAgent(
    coworkerId: string,
    input: {
      preset?: string
      cwd?: string
      model?: string
      prompt: string
    },
  ): Promise<Record<string, unknown>> {
    if (!this.options.config.exposeAgents.allowLocalAgents) {
      throw new Error('local agents are not exposed to teammates')
    }
    const agents = serviceOf<DshAgents>(this.options.ctx, 'agents')
    if (!agents) throw new Error('DSH agents service is unavailable')
    const presets = serviceOf<DshAgentPresets>(this.options.ctx, 'agentPresets')
    const preferred =
      input.preset ??
      this.options.config.coworkers.find((coworker) => coworker.id === coworkerId)?.agentPreset
    const resolved = presets ? await presets.resolve(preferred) : undefined
    const allowed = this.options.config.exposeAgents.presets
    if (resolved && Array.isArray(allowed) && !allowed.includes(resolved.id)) {
      throw new Error(`agent preset ${resolved.id} is not exposed to teammates`)
    }
    const sessionId = randomUUID()
    const handle = await agents.create({
      sessionId,
      meta: {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(resolved ? { agentPreset: resolved.id } : {}),
        isSeeded: false,
      },
      ...(input.model ? { agentOptions: this.agentOptions(input.model) } : {}),
      ...(presets && resolved
        ? {
            setup: async (agentCtx: unknown) => {
              await presets.mount(agentCtx, resolved.id)
            },
          }
        : {}),
    })
    if (input.prompt.trim()) handle.agent.followup(userPrompt(input.prompt))
    return {
      session_id: sessionId,
      agent_id: handle.agent.id,
      preset: resolved?.id ?? null,
    }
  }

  private async resumeLocalAgent(input: {
    sessionId: string
    prompt: string
  }): Promise<Record<string, unknown>> {
    if (!this.options.config.exposeAgents.allowLocalAgents) {
      throw new Error('local agents are not exposed to teammates')
    }
    if (!input.sessionId) throw new Error('session_id is required')
    const agents = serviceOf<DshAgents>(this.options.ctx, 'agents')
    if (!agents) throw new Error('DSH agents service is unavailable')
    const handle = await agents.resume({ resumeSessionId: input.sessionId })
    if (input.prompt.trim()) handle.agent.followup(userPrompt(input.prompt))
    return { session_id: handle.agent.id, agent_id: handle.agent.id, resumed: true }
  }

  private agentOptions(model: string): { provider?: string; model?: string } {
    const slash = model.indexOf('/')
    if (slash > 0) return { provider: model.slice(0, slash), model: model.slice(slash + 1) }
    return { model }
  }

  async capabilities(): Promise<{
    presets: Array<Record<string, unknown>>
    subagents: string[]
  }> {
    const exposed = this.options.config.exposeAgents
    const presetsService = serviceOf<DshAgentPresets>(this.options.ctx, 'agentPresets')
    const listed = presetsService?.list()
    const presets: DshAgentPresetRow[] = listed
      ? await listed.then((rows) => [...rows]).catch(() => [])
      : []
    const filtered = presets.filter(
      (preset) => exposed.presets === null || exposed.presets.includes(preset.id),
    )
    const subagents = [...this.subagentNames].filter(
      (name) => exposed.subagents === null || exposed.subagents.includes(name),
    )
    return {
      presets: filtered.map((preset) => ({
        id: preset.id,
        name: preset.name ?? preset.id,
        description: preset.description ?? '',
        default: preset.isDefault === true,
        broken: preset.broken ?? null,
      })),
      subagents,
    }
  }

  /** Publish one `desktop.actor.snapshot` per online teammate (deduplicated, 5m heartbeat). */
  async publishSnapshots(force = false): Promise<void> {
    if (this.disposed) return
    const capabilities = await this.capabilities()
    const conversations = await this.listConversations(50)
    const projects = new Map<string, Record<string, unknown>>()
    for (const conversation of conversations) {
      const key = conversation.project_id
      const project = projects.get(key) ?? {
        project_id: key,
        name: key,
        ...(conversation.path ? { path: conversation.path } : {}),
        recent_conversations: [],
        matched_conversation_count: 0,
        complete: true,
      }
      const list = project['recent_conversations'] as unknown[]
      if (list.length < 20) {
        list.push({
          conversation_id: conversation.conversation_id,
          title: conversation.title,
          mode: conversation.mode,
          updated_at: conversation.updated_at,
        })
      }
      project['matched_conversation_count'] = Number(project['matched_conversation_count']) + 1
      projects.set(key, project)
    }
    const payload = {
      desktop_id: 'dsh',
      display_name: this.options.config.displayName,
      actor_id: this.options.config.actorId,
      client_kind: 'dsh',
      display_label: this.options.config.displayName,
      protocol_version: 1,
      capabilities: {
        presets: capabilities.presets.map((preset) => preset['id']),
        subagents: capabilities.subagents,
        exposed_actors: [
          ...new Set(
            this.options.config.coworkers.flatMap((coworker) => [...coworker.exposedActors]),
          ),
        ],
        permissions: this.options.config.coworkers.map((coworker) => ({
          coworker_id: coworker.id,
          permissions_mode: coworker.permissionsMode,
          approvals_reviewer: coworker.approvalsReviewer,
        })),
        local_agents: this.options.config.exposeAgents.allowLocalAgents,
        rooms: true,
        attention: true,
        proactive_chat: true,
      },
      projects: [...projects.values()],
    }
    const serialized = JSON.stringify(payload)
    const due = Date.now() - this.lastPublishedAt >= SNAPSHOT_HEARTBEAT_MS
    if (!force && serialized === this.lastSnapshot && !due) return
    const online = this.options.pool.list().filter((item) => item.online)
    if (online.length === 0) return
    let published = false
    for (const coworker of online) {
      try {
        await this.options.pool.postDesktopEvent(coworker.id, 'desktop.actor.snapshot', payload)
        published = true
      } catch (error) {
        this.options.logger?.warn(
          `actor snapshot to ${coworker.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    if (published) {
      this.lastSnapshot = serialized
      this.lastPublishedAt = Date.now()
    }
  }

  startSnapshots(): void {
    if (this.snapshotTimer) return
    void this.publishSnapshots(true)
    this.snapshotTimer = setInterval(() => {
      void this.publishSnapshots(false)
    }, SNAPSHOT_INTERVAL_MS)
    this.snapshotTimer.unref?.()
    this.heartbeatTimer = setInterval(() => {
      void this.publishSnapshots(true)
    }, SNAPSHOT_HEARTBEAT_MS)
    this.heartbeatTimer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.snapshotTimer) clearInterval(this.snapshotTimer)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.snapshotTimer = null
    this.heartbeatTimer = null
    for (const pending of this.approvalWaiters.values()) {
      clearTimeout(pending.timer)
      pending.resolve('cancelled')
    }
    this.approvalWaiters.clear()
    for (const pending of this.questionWaiters.values()) {
      clearTimeout(pending.timer)
      pending.resolve({
        answers: pending.request.questions.map((question) => ({
          id: question.id,
          selected: [],
        })),
      })
    }
    this.questionWaiters.clear()
    for (const waiter of [...this.replyWaiters]) {
      clearTimeout(waiter.timer)
      waiter.signal?.removeEventListener('abort', () => {})
      this.replyWaiters.delete(waiter)
    }
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // A already-disposed hook is harmless.
      }
    }
  }
}

function isAnswersObject(value: unknown): value is { answers: unknown[] } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    Array.isArray((value as { answers?: unknown }).answers)
  )
}

function userPrompt(prompt: string): {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: string; [key: string]: unknown }
} {
  return {
    id: randomUUID(),
    role: 'user',
    content: textBlocks(prompt),
    source: { kind: 'coworker', coworkerId: 'dsh', actor: 'teammate' },
  }
}

export type { ProactiveBridgeMode }
