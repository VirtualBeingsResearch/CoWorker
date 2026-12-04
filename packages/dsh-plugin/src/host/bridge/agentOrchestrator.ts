import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { tr } from '@coworker/core'
import type {
  ApprovalOutcome,
  ApprovalRequest,
  DshAgent,
  DshAgentPresets,
  DshAgents,
  DshAgentPresetRow,
  DshContext,
  DshMessage,
  DshSessionHeader,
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

const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000
const DEFAULT_REPLY_TIMEOUT_MS = 2 * 60_000
const KNOWN_SUBAGENTS = ['codex', 'claude-code', 'claude', 'spawn', 'fork', 'acp'] as const
/** Operations the Workbench exposes through `communicate(..., extra={operation})`. */
const WORKBENCH_OPERATIONS = [
  'list_projects',
  'list_conversations',
  'get_capabilities',
  'read_conversation',
  'status',
  'start_local_agent',
  'resume_local_agent',
  'cancel_local_agent',
  'resolve_request',
] as const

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
  /** When set, only a reply on this local session may resolve the waiter. */
  readonly sessionId?: string
  readonly resolve: (message: ProactiveMessage) => void
  readonly timer: NodeJS.Timeout
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

/** One extracted user/assistant message from a DSH session event stream. */
interface ExtractedSessionMessage {
  readonly role: string
  readonly text: string
  readonly timestamp?: string
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Read a title from either a direct read or one batched observation result. */
function titleFromObservation(value: unknown): string {
  if (typeof value === 'string') return value
  const item = record(value)
  if (item['status'] === 'fulfilled') {
    const title = record(record(item['value'])['title'])
    return text(title['title'])
  }
  return text(item['title'])
}

function activeTurnKey(sessionId: string, coworkerId: string): string {
  return `${sessionId}::${coworkerId}`
}

function normalizePathForMatch(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function pathBasename(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

/** Plain text of one message `content` value: a string or text blocks. */
function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    const rec = record(block)
    if (rec['type'] === 'text' && typeof rec['text'] === 'string') parts.push(rec['text'])
  }
  return parts.join('\n')
}

/**
 * Defensive extractor for a DSH session event stream.
 *
 * Handles wrapped events (`{ type: 'user/message', data: { role, content } }`)
 * and direct message objects (`{ role, content }`), ignores tool-only/empty
 * events, and keeps user/assistant text only.
 */
function extractSessionMessages(events: readonly unknown[]): ExtractedSessionMessage[] {
  const messages: ExtractedSessionMessage[] = []
  for (const raw of events) {
    const event = record(raw)
    if (Object.keys(event).length === 0) continue
    const eventType = text(event['type'])
    const data = record(event['data'])
    const candidate = Object.keys(data).length > 0 ? data : event
    const roleFromType = eventType.includes('/') ? eventType.slice(0, eventType.indexOf('/')) : ''
    const role = text(candidate['role']) || roleFromType
    if (role !== 'user' && role !== 'assistant') continue
    // A tool-result or internal event may still carry a role; only real turns count.
    if (eventType && roleFromType && roleFromType !== role) continue
    const textValue = extractMessageText(candidate['content']).trim()
    if (!textValue) continue
    const source = record(candidate['source'])
    if (source['kind'] === 'tool') continue
    const rawTimestamp = candidate['timestamp'] ?? event['timestamp']
    const timestamp =
      typeof rawTimestamp === 'string'
        ? rawTimestamp
        : typeof rawTimestamp === 'number'
          ? new Date(rawTimestamp).toISOString()
          : ''
    messages.push({ role, text: textValue, ...(timestamp ? { timestamp } : {}) })
  }
  return messages
}

function truncateMessageText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`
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
  /** `sessionId` -> coworker ids that already received the collaboration hint. */
  private readonly hintedPeers = new Map<string, Set<string>>()
  private readonly knownLocalSessions = new Set<string>()
  /** `${sessionId}::${coworkerId}` -> the CoWorker-initiated turn awaiting completion. */
  private readonly activeTurns = new Map<string, { seq: number; explicitlySent: boolean }>()
  private turnSeq = 0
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
        const sessionId = text(exec.agent?.id) || text(exec.agent?.session?.id)
        if (sessionId) {
          // A local agent answered explicitly: its own turn must not be
          // auto-forwarded again when the turn finishes.
          this.markTurnExplicitReply(sessionId, coworkerId)
          this.knownLocalSessions.add(sessionId)
        }
        const messageId = await this.options.pool.postDesktopEvent(
          coworkerId,
          'desktop.thread.event',
          {
            message: messageText,
            actor_id: this.options.config.actorId,
            source_kind: 'local_agent',
            ...(sessionId ? { session_id: sessionId } : {}),
          },
          sessionId || undefined,
        )
        const result: Record<string, unknown> = { delivered: true, messageId }
        if (input['awaitReply'] === true) {
          const reply = await this.waitForReply(
            coworkerId,
            sessionId || undefined,
            exec.signal,
            this.replyTimeoutMs(),
          )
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
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<ProactiveMessage | null> {
    return new Promise<ProactiveMessage | null>((resolve) => {
      const waiter: ReplyWaiter = {
        coworkerId,
        ...(sessionId ? { sessionId } : {}),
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
      // A session-scoped wait must never steal a human `main` chat reply.
      if (waiter.sessionId && waiter.sessionId !== message.channelId) continue
      waiter.resolve(message)
    }
    if (message.fromUser) return
    await this.bridgeToSession(message)
  }

  /**
   * Deliver one teammate message straight into its local DSH session.
   *
   * Returns `false` when `sessionId` is not a known local session so the caller
   * can fall back to ordinary channel handling.
   */
  async handleSessionMessage(coworkerId: string, payloadValue: unknown): Promise<boolean> {
    const payload = record(payloadValue)
    const sessionId = text(payload['conversation_id']).trim()
    if (!sessionId) return false
    const textValue = text(payload['content'] ?? payload['message'])
    const actor = text(payload['actor']) || 'main'
    const actorName = text(payload['actor_name']) || undefined

    const waiters = [...this.replyWaiters].filter(
      (waiter) =>
        waiter.coworkerId === coworkerId && (!waiter.sessionId || waiter.sessionId === sessionId),
    )
    if (waiters.length > 0) {
      const message: ProactiveMessage = {
        id: text(payload['id']) || randomUUID(),
        coworkerId,
        channelId: sessionId,
        actor,
        ...(actorName ? { actorName } : {}),
        text: textValue,
        attachments: Array.isArray(payload['attachments']) ? payload['attachments'] : [],
        extra: record(payload['extra']),
        timestamp: text(payload['timestamp']) || this.now().toISOString(),
        fromUser: false,
      }
      for (const waiter of waiters) waiter.resolve(message)
    }

    if (!(await this.isKnownLocalSession(sessionId))) return false

    if (!this.options.config.exposeAgents.allowLocalAgents) {
      try {
        await this.options.pool.postDesktopEvent(
          coworkerId,
          'desktop.error',
          {
            message: tr('channel.desktop.local_agents_disabled'),
            conversation_id: sessionId,
          },
          sessionId,
        )
      } catch (error) {
        this.options.logger?.warn(
          `local_agents_disabled notice failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      return true
    }

    const { agent } = await this.resumeAgent(sessionId)
    this.knownLocalSessions.add(sessionId)
    await this.deliverFromCoworker(agent, sessionId, coworkerId, textValue, {
      mode: 'followup',
      actor,
      ...(actorName ? { actorName } : {}),
    })
    return true
  }

  private async isKnownLocalSession(sessionId: string): Promise<boolean> {
    if (this.knownLocalSessions.has(sessionId)) return true
    const ctx = this.options.ctx
    if (serviceOf<DshAgents>(ctx, 'agents')?.get(sessionId)) return true
    if (
      serviceOf<{ list(): DshSession[]; get(id: string): DshSession | undefined }>(
        ctx,
        'sessions',
      )?.get(sessionId)
    ) {
      return true
    }
    const sessionQuery = serviceOf<DshSessionQuery>(ctx, 'sessionQuery')
    if (!sessionQuery) return false
    try {
      const records = await sessionQuery.listSessions()
      return records.some((item) => item.header.id === sessionId)
    } catch {
      return false
    }
  }

  /**
   * Deliver a prompt from a teammate with the first-time collaboration hint,
   * real coworker provenance, and a `whenIdle` auto-reply fallback.
   */
  private async deliverFromCoworker(
    agent: DshAgent,
    sessionId: string,
    coworkerId: string,
    prompt: string,
    options: { mode?: 'followup' | 'notice'; actor?: string; actorName?: string } = {},
  ): Promise<void> {
    if (!prompt.trim()) return
    this.knownLocalSessions.add(sessionId)
    const coworkerName = this.coworkerDisplayName(coworkerId)
    const includeHint = await this.shouldIncludeCollabHint(sessionId, coworkerId)
    const hint = tr('prompt.coworker_bridge.collab_hint', {
      coworker_name: coworkerName,
      coworker_id: coworkerId,
    })
    const body = includeHint ? `${hint}\n\n${prompt}` : prompt
    const message = {
      id: randomUUID(),
      role: 'user' as const,
      content: textBlocks(body),
      source: {
        kind: 'coworker',
        coworkerId,
        coworkerName,
        actor: options.actor || 'main',
        ...(options.actorName ? { actorName: options.actorName } : {}),
      },
    }
    const mode = options.mode ?? 'followup'
    if (mode !== 'followup') {
      await this.deliver(agent, message as never, mode)
      return
    }
    const key = activeTurnKey(sessionId, coworkerId)
    const seq = ++this.turnSeq
    this.activeTurns.set(key, { seq, explicitlySent: false })
    // Count existing events first so the fallback only reads this turn's reply.
    const baselineCount = await this.countSessionEvents(sessionId)
    await this.deliver(agent, message as never, mode)
    if (typeof agent.whenIdle === 'function') {
      void this.watchTurnCompletion(agent, sessionId, coworkerId, seq, baselineCount)
    }
  }

  private coworkerDisplayName(coworkerId: string): string {
    return (
      this.options.config.coworkers.find((coworker) => coworker.id === coworkerId)?.displayName ??
      coworkerId
    )
  }

  /**
   * Whether this session has not yet told this teammate how to answer.
   *
   * Resuming a session that already contains a message from the same coworker
   * must not repeat the hint, so the persisted events are inspected once.
   */
  private async shouldIncludeCollabHint(sessionId: string, coworkerId: string): Promise<boolean> {
    if (this.hintedPeers.get(sessionId)?.has(coworkerId)) return false
    const sessionQuery = serviceOf<DshSessionQuery>(this.options.ctx, 'sessionQuery')
    if (sessionQuery?.readSession) {
      try {
        const session = await sessionQuery.readSession(sessionId)
        const events = Array.isArray(session?.events) ? session.events : []
        const alreadyHinted = events.some((event) => {
          const rec = record(event)
          const source = record(rec['source'])
          const nestedSource = record(record(rec['data'])['source'])
          const candidate = Object.keys(source).length > 0 ? source : nestedSource
          return candidate['kind'] === 'coworker' && candidate['coworkerId'] === coworkerId
        })
        if (alreadyHinted) {
          this.rememberHintedPeer(sessionId, coworkerId)
          return false
        }
      } catch {
        // A failed read falls through to the in-memory deduplication only.
      }
    }
    this.rememberHintedPeer(sessionId, coworkerId)
    return true
  }

  private rememberHintedPeer(sessionId: string, coworkerId: string): void {
    const peers = this.hintedPeers.get(sessionId) ?? new Set<string>()
    peers.add(coworkerId)
    this.hintedPeers.set(sessionId, peers)
  }

  private async countSessionEvents(sessionId: string): Promise<number> {
    const sessionQuery = serviceOf<DshSessionQuery>(this.options.ctx, 'sessionQuery')
    if (!sessionQuery?.readSession) return 0
    try {
      const session = await sessionQuery.readSession(sessionId)
      return Array.isArray(session?.events) ? session.events.length : 0
    } catch {
      return 0
    }
  }

  /** Whether this local turn already answered through `send_to_coworker`. */
  private markTurnExplicitReply(sessionId: string, coworkerId: string): void {
    const key = activeTurnKey(sessionId, coworkerId)
    const turn = this.activeTurns.get(key)
    if (!turn) return
    this.activeTurns.set(key, { seq: turn.seq, explicitlySent: true })
  }

  /**
   * Wait for the CoWorker-initiated turn to finish and forward its final
   * assistant reply when the agent did not call `send_to_coworker` itself.
   */
  private async watchTurnCompletion(
    agent: DshAgent,
    sessionId: string,
    coworkerId: string,
    seq: number,
    baselineCount: number,
  ): Promise<void> {
    try {
      await agent.whenIdle?.()
    } catch {
      return
    }
    if (this.disposed) return
    const key = activeTurnKey(sessionId, coworkerId)
    const turn = this.activeTurns.get(key)
    if (!turn || turn.seq !== seq || turn.explicitlySent) return
    this.activeTurns.delete(key)
    const replyText = await this.latestAssistantText(sessionId, baselineCount)
    if (!replyText) return
    try {
      await this.options.pool.postDesktopEvent(
        coworkerId,
        'desktop.thread.event',
        {
          message: replyText,
          session_id: sessionId,
          actor_id: this.options.config.actorId,
          source_kind: 'local_agent',
          auto_reply: true,
        },
        sessionId,
      )
    } catch (error) {
      this.options.logger?.warn(
        `auto reply to ${coworkerId} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  private async latestAssistantText(sessionId: string, baselineCount: number): Promise<string> {
    const sessionQuery = serviceOf<DshSessionQuery>(this.options.ctx, 'sessionQuery')
    if (!sessionQuery?.readSession) return ''
    try {
      const session = await sessionQuery.readSession(sessionId)
      const events = Array.isArray(session?.events) ? session.events : []
      const produced = extractSessionMessages(events.slice(Math.max(0, baselineCount)))
      for (let index = produced.length - 1; index >= 0; index -= 1) {
        const message = produced[index]!
        if (message.role === 'assistant' && message.text.trim()) return message.text
      }
    } catch {
      // A failed read leaves nothing to forward.
    }
    return ''
  }

  /**
   * Deliver one proactive message to the DSH session chosen by the message
   * itself (explicit target / new session) or by `proactiveBridge.targetMode`.
   */
  private async bridgeToSession(message: ProactiveMessage): Promise<void> {
    const bridge = this.options.config.proactiveBridge
    if (bridge.mode === 'none') return
    const agents = serviceOf<DshAgents>(this.options.ctx, 'agents')
    if (!agents) return
    const displayName =
      this.options.config.coworkers.find((item) => item.id === message.coworkerId)?.displayName ??
      message.coworkerId
    const userMessage = userMessageFromCoworker(message, displayName)
    const deliveryMode = bridge.mode === 'notice' ? 'notice' : 'followup'
    const extra = record(message.extra)
    const explicitSessionId =
      text(extra['target_session_id']) ||
      text(extra['session_id']) ||
      text(extra['conversation_id'])
    const wantsNew =
      extra['new_session'] === true || text(extra['session_action']).toLowerCase() === 'new'
    try {
      if (wantsNew) {
        if (!this.options.config.exposeAgents.allowLocalAgents) {
          this.options.logger?.warn(
            'proactive bridge cannot create a session: local agents are disabled',
          )
          return
        }
        const created = await this.createAgent(message.coworkerId, {})
        await this.deliver(created.agent, userMessage, deliveryMode)
        return
      }
      if (explicitSessionId) {
        const target = await this.resumeAgent(explicitSessionId)
        await this.deliver(target.agent, userMessage, deliveryMode)
        return
      }

      const targetMode = bridge.targetMode
      if (targetMode === 'fixed') {
        if (!bridge.sessionId) {
          this.options.logger?.warn(
            'proactive bridge targetMode is fixed but no sessionId is configured',
          )
          return
        }
        const target = await this.resumeAgent(bridge.sessionId)
        await this.deliver(target.agent, userMessage, deliveryMode)
        return
      }
      if (targetMode === 'new') {
        if (!this.options.config.exposeAgents.allowLocalAgents) {
          this.options.logger?.warn(
            'proactive bridge cannot create a session: local agents are disabled',
          )
          return
        }
        const created = await this.createAgent(message.coworkerId, {})
        await this.deliver(created.agent, userMessage, deliveryMode)
        return
      }

      // `coworker` and `latest` both continue the most recently active live
      // session, then the newest recorded conversation, and only create a new
      // session when the Host exposes local agents.
      const live = this.mostRecentLiveAgent(agents)
      if (live) {
        await this.deliver(live, userMessage, deliveryMode)
        return
      }
      const [conversation] = await this.listConversations(1)
      if (conversation) {
        const target = await this.resumeAgent(conversation.conversation_id)
        await this.deliver(target.agent, userMessage, deliveryMode)
        return
      }
      if (this.options.config.exposeAgents.allowLocalAgents) {
        const created = await this.createAgent(message.coworkerId, {})
        await this.deliver(created.agent, userMessage, deliveryMode)
      }
    } catch (error) {
      this.options.logger?.warn(
        `proactive bridge failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private mostRecentLiveAgent(agents: DshAgents): DshAgent | undefined {
    return [...agents.list()].sort((left, right) => {
      const leftAt = left.session?.header.createdAt ?? 0
      const rightAt = right.session?.header.createdAt ?? 0
      return rightAt - leftAt
    })[0]
  }

  private async resumeAgent(sessionId: string): Promise<{ agent: DshAgent; liveReused: boolean }> {
    const agents = serviceOf<DshAgents>(this.options.ctx, 'agents')
    if (!agents) throw new Error('DSH agents service is unavailable')
    const live = agents.get(sessionId)
    if (live) return { agent: live, liveReused: true }
    const handle = await agents.resume({ resumeSessionId: sessionId })
    return { agent: handle.agent, liveReused: false }
  }

  private async deliver(
    agent: DshAgent,
    prompt: DshMessage,
    mode: 'followup' | 'notice',
  ): Promise<void> {
    const message = prompt
    const hasText = message.content.some((block) => {
      const candidate = block as { type?: string; text?: unknown }
      return (
        candidate.type === 'text' &&
        typeof candidate.text === 'string' &&
        candidate.text.trim().length > 0
      )
    })
    if (!hasText) return
    if (mode === 'notice') {
      if (!agent.session) throw new Error(`session ${agent.id} has no writable session surface`)
      agent.session.append('user/message', message as never, { surfaceOp: 'append' })
      return
    }
    agent.followup(message as never)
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
      const prompt = text(extra['prompt']) || text(payload['content']) || text(payload['message'])
      const mode: 'followup' | 'notice' = text(extra['mode']) === 'notice' ? 'notice' : 'followup'
      const requestedSessionId =
        text(extra['session_id']) ||
        text(extra['conversation_id']) ||
        text(payload['conversation_id'])
      const actor = text(extra['actor']) || text(payload['actor']) || 'main'
      const actorName = text(extra['actor_name']) || text(payload['actor_name']) || undefined

      if (operation === 'list_projects') {
        const result = await this.listProjects(extra)
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (operation === 'list_conversations') {
        const result = await this.listConversationsForCommand(extra)
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (
        operation === 'get_capabilities' ||
        operation === 'capabilities' ||
        operation === 'inspect_workbench'
      ) {
        const result = await this.getCapabilitiesFor(coworkerId)
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (operation === 'read_conversation' || operation === 'get_conversation_summary') {
        const result = await this.readConversation(extra, payload)
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (operation === 'status' || operation === 'ping') {
        await this.replyCommand(coworkerId, requestId, {
          ok: true,
          status: this.workbenchStatus(coworkerId),
        })
        return
      }
      if (
        operation === 'start_local_agent' ||
        operation === 'new_local_agent' ||
        (operation === 'assign_local_agent' &&
          (extra['new_session'] === true || !requestedSessionId))
      ) {
        const result = await this.createLocalAgent(coworkerId, {
          preset: text(extra['preset']) || undefined,
          cwd: text(extra['cwd']) || undefined,
          model: text(extra['model']) || undefined,
          prompt,
          mode,
          actor,
          ...(actorName ? { actorName } : {}),
        })
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (
        operation === 'resume_local_agent' ||
        operation === 'continue_local_agent' ||
        operation === 'assign_local_agent'
      ) {
        const result = await this.resumeLocalAgent({
          coworkerId,
          sessionId: requestedSessionId,
          prompt,
          mode,
          actor,
          ...(actorName ? { actorName } : {}),
        })
        await this.replyCommand(coworkerId, requestId, { ok: true, ...result })
        return
      }
      if (operation === 'cancel_local_agent') {
        const sessionId = requestedSessionId
        const agent = sessionId
          ? serviceOf<DshAgents>(this.options.ctx, 'agents')?.get(sessionId)
          : undefined
        let cancelled = false
        if (agent && 'cancel' in agent) {
          const cancel = (agent as unknown as { cancel?: (cause: string) => void }).cancel
          if (cancel) {
            cancel.call(agent, 'user-cancel')
            cancelled = true
          }
        }
        await this.replyCommand(coworkerId, requestId, {
          ok: true,
          session_id: sessionId,
          cancelled,
        })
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

  /** Aggregate sessions into project rows, newest project first. */
  private async listProjects(extra: Record<string, unknown>): Promise<Record<string, unknown>> {
    const filter = { ...extra, ...record(extra['filter']) }
    const query = text(filter['query']).trim().toLowerCase()
    const liveOnly = filter['live_only'] === true
    const rawLimit = Number(filter['limit'])
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50
    const conversations = await this.listConversations(200)
    const projects = new Map<
      string,
      {
        project_id: string
        name: string
        path?: string
        conversation_count: number
        live_count: number
        latest_updated_at: string
      }
    >()
    for (const conversation of conversations) {
      const key = `${conversation.project_id}\u0000${conversation.path ?? ''}`
      const existing = projects.get(key)
      if (existing) {
        existing.conversation_count += 1
        if (conversation.live) existing.live_count += 1
        if (conversation.updated_at > existing.latest_updated_at) {
          existing.latest_updated_at = conversation.updated_at
        }
        continue
      }
      projects.set(key, {
        project_id: conversation.project_id,
        name: conversation.project_id,
        ...(conversation.path ? { path: conversation.path } : {}),
        conversation_count: 1,
        live_count: conversation.live ? 1 : 0,
        latest_updated_at: conversation.updated_at,
      })
    }
    let rows = [...projects.values()]
    if (query) {
      rows = rows.filter((row) =>
        [row.project_id, row.name, row.path ?? ''].some((value) =>
          value.toLowerCase().includes(query),
        ),
      )
    }
    if (liveOnly) rows = rows.filter((row) => row.live_count > 0)
    rows.sort((left, right) => right.latest_updated_at.localeCompare(left.latest_updated_at))
    return { total: rows.length, projects: rows.slice(0, limit) }
  }

  /** Filter the session index for `list_conversations`. */
  private async listConversationsForCommand(
    extra: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const filter = { ...extra, ...record(extra['filter']) }
    const projectId = text(filter['project_id']).trim().toLowerCase()
    const cwd = (text(filter['cwd']) || text(filter['path'])).trim()
    const normalizedCwd = cwd ? normalizePathForMatch(cwd) : ''
    const liveOnly = filter['live_only'] === true
    const query = text(filter['query']).trim().toLowerCase()
    const rawLimit = Number(filter['limit'])
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 20
    const conversations = await this.listConversations(200)
    let filtered = [...conversations]
    if (projectId) {
      filtered = filtered.filter(
        (conversation) =>
          conversation.project_id.toLowerCase() === projectId ||
          (conversation.path ? pathBasename(conversation.path).toLowerCase() === projectId : false),
      )
    }
    if (normalizedCwd) {
      const cwdPrefix = normalizedCwd.endsWith('/') ? normalizedCwd : `${normalizedCwd}/`
      filtered = filtered.filter((conversation) => {
        if (!conversation.path) return false
        const candidate = normalizePathForMatch(conversation.path)
        return candidate === normalizedCwd || candidate.startsWith(cwdPrefix)
      })
    }
    if (liveOnly) filtered = filtered.filter((conversation) => conversation.live)
    if (query) {
      filtered = filtered.filter((conversation) =>
        [
          conversation.title,
          conversation.project_id,
          conversation.path ?? '',
          conversation.conversation_id,
        ].some((value) => value.toLowerCase().includes(query)),
      )
    }
    return { total: filtered.length, conversations: filtered.slice(0, limit) }
  }

  private async getCapabilitiesFor(coworkerId: string): Promise<Record<string, unknown>> {
    // Read live so hot config changes (new presets/subagents) show immediately.
    const capabilities = await this.capabilities()
    const coworkerCfg = this.options.config.coworkers.find((item) => item.id === coworkerId)
    return {
      capabilities: {
        actor_id: this.options.config.actorId,
        display_name: this.options.config.displayName,
        local_agents: this.options.config.exposeAgents.allowLocalAgents,
        presets: capabilities.presets,
        subagents: capabilities.subagents,
        permissions_mode: coworkerCfg?.permissionsMode ?? 'delegate',
        approvals_reviewer: coworkerCfg?.approvalsReviewer ?? 'none',
        operations: [...WORKBENCH_OPERATIONS],
      },
    }
  }

  private workbenchStatus(coworkerId: string): Record<string, unknown> {
    const poolStatus = this.options.pool.statusOf(coworkerId)
    const liveSessionCount = serviceOf<DshAgents>(this.options.ctx, 'agents')?.list().length ?? 0
    return {
      ...(poolStatus && typeof poolStatus === 'object' ? poolStatus : {}),
      actor_id: this.options.config.actorId,
      display_name: this.options.config.displayName,
      local_agents: this.options.config.exposeAgents.allowLocalAgents,
      live_session_count: liveSessionCount,
    }
  }

  /** Read one session's most recent user/assistant messages. */
  private async readConversation(
    extra: Record<string, unknown>,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId =
      text(extra['session_id']) ||
      text(extra['conversation_id']) ||
      text(payload['conversation_id'])
    if (!sessionId.trim()) throw new Error('conversation_id is required')
    const filter = { ...extra, ...record(extra['filter']) }
    const rawLimit = Number(filter['limit'])
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 10
    const rawMaxChars = Number(filter['max_chars'])
    const maxChars = Number.isFinite(rawMaxChars)
      ? Math.min(Math.max(Math.trunc(rawMaxChars), 50), 2000)
      : 400

    const loaded = await this.loadSessionForRead(sessionId)
    if (!loaded) throw new Error(`conversation not found: ${sessionId}`)
    const allMessages = extractSessionMessages(loaded.events)
    const summaries = await this.listConversations(200).catch(() => [])
    const summary = summaries.find((item) => item.conversation_id === sessionId)
    const header = loaded.header
    const cwd = text(header?.cwd)
    const projectId =
      summary?.project_id ?? (cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) : 'conversations')
    const title = summary?.title || text(header?.title) || `${projectId} · ${sessionId.slice(0, 8)}`
    const mode = summary?.mode || text(header?.agentPreset) || 'default'
    const live =
      summary?.live === true ||
      serviceOf<DshAgents>(this.options.ctx, 'agents')?.get(sessionId) !== undefined
    const recent = allMessages.slice(Math.max(0, allMessages.length - limit))
    return {
      conversation_id: sessionId,
      title,
      project_id: projectId,
      ...(cwd ? { path: cwd } : {}),
      mode,
      live,
      message_count: allMessages.length,
      messages: recent.map((message) => ({
        role: message.role,
        text: truncateMessageText(message.text, maxChars),
        ...(message.timestamp ? { timestamp: message.timestamp } : {}),
      })),
    }
  }

  private async loadSessionForRead(
    sessionId: string,
  ): Promise<{ header?: DshSessionHeader; events: readonly unknown[] } | null> {
    const sessionQuery = serviceOf<DshSessionQuery>(this.options.ctx, 'sessionQuery')
    if (sessionQuery?.readSession) {
      try {
        const session = await sessionQuery.readSession(sessionId)
        if (session && (session.header || Array.isArray(session.events))) {
          return {
            ...(session.header ? { header: session.header } : {}),
            events: Array.isArray(session.events) ? session.events : [],
          }
        }
      } catch {
        // Fall through to the live registry.
      }
    }
    const live = serviceOf<{ list(): DshSession[]; get(id: string): DshSession | undefined }>(
      this.options.ctx,
      'sessions',
    )?.get(sessionId)
    if (live) return { header: live.header, events: [] }
    const agent = serviceOf<DshAgents>(this.options.ctx, 'agents')?.get(sessionId)
    if (agent?.session) return { header: agent.session.header, events: [] }
    if (sessionQuery) {
      try {
        const records = await sessionQuery.listSessions()
        const found = records.find((item) => item.header.id === sessionId)
        if (found) return { header: found.header, events: [] }
      } catch {
        // No readable index either.
      }
    }
    return null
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
    const selected = sorted.slice(0, Math.max(1, limit))
    const foldedTitles = new Map<string, string>()
    if (sessionQuery?.readTitleSnapshots) {
      try {
        const results = await sessionQuery.readTitleSnapshots(
          selected.map((recordItem) => recordItem.header.id),
        )
        results.forEach((result, index) => {
          const title = titleFromObservation(result)
          const id = text(record(result)['sessionId']) || selected[index]?.header.id
          if (title && id) foldedTitles.set(id, title)
        })
      } catch {
        // Titles are decorative; a failed fold still leaves usable records.
      }
    } else if (sessionQuery?.readTitle) {
      await Promise.all(
        selected.map(async (recordItem) => {
          try {
            const title = titleFromObservation(await sessionQuery.readTitle!(recordItem.header.id))
            if (title) foldedTitles.set(recordItem.header.id, title)
          } catch {
            // Ignore one unreadable title.
          }
        }),
      )
    }
    return selected.map((recordItem) => {
      const header = recordItem.header
      const cwd = header.cwd ?? ''
      const projectId = cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) || cwd : 'conversations'
      const createdAt = header.createdAt ?? this.now().getTime()
      const title =
        text(recordItem.title) ||
        text(record(header)['title']) ||
        foldedTitles.get(header.id) ||
        `${projectId} · ${header.id.slice(0, 8)}`
      return {
        conversation_id: header.id,
        title,
        mode: header.agentPreset ?? 'default',
        updated_at: new Date(createdAt).toISOString(),
        project_id: projectId,
        ...(cwd ? { path: cwd } : {}),
        live: recordItem.live === true || sessions?.get(header.id) !== undefined,
      }
    })
  }

  private async createAgent(
    coworkerId: string,
    input: {
      preset?: string
      cwd?: string
      model?: string
    },
  ): Promise<{ sessionId: string; agent: DshAgent; preset: string | null }> {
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
    return { sessionId, agent: handle.agent, preset: resolved?.id ?? null }
  }

  private async createLocalAgent(
    coworkerId: string,
    input: {
      preset?: string
      cwd?: string
      model?: string
      prompt: string
      mode?: 'followup' | 'notice'
      actor?: string
      actorName?: string
    },
  ): Promise<Record<string, unknown>> {
    const created = await this.createAgent(coworkerId, input)
    this.knownLocalSessions.add(created.sessionId)
    if (input.prompt.trim()) {
      await this.deliverFromCoworker(created.agent, created.sessionId, coworkerId, input.prompt, {
        mode: input.mode ?? 'followup',
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.actorName ? { actorName: input.actorName } : {}),
      })
    }
    return {
      session_id: created.sessionId,
      agent_id: created.agent.id,
      preset: created.preset,
      created: true,
    }
  }

  private async resumeLocalAgent(input: {
    coworkerId: string
    sessionId: string
    prompt: string
    mode?: 'followup' | 'notice'
    actor?: string
    actorName?: string
  }): Promise<Record<string, unknown>> {
    if (!this.options.config.exposeAgents.allowLocalAgents) {
      throw new Error('local agents are not exposed to teammates')
    }
    if (!input.sessionId) throw new Error('session_id is required')
    const { agent, liveReused } = await this.resumeAgent(input.sessionId)
    this.knownLocalSessions.add(input.sessionId)
    if (input.prompt.trim()) {
      await this.deliverFromCoworker(agent, input.sessionId, input.coworkerId, input.prompt, {
        mode: input.mode ?? 'followup',
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.actorName ? { actorName: input.actorName } : {}),
      })
    }
    return {
      session_id: input.sessionId,
      agent_id: agent.id,
      resumed: true,
      live_reused: liveReused,
    }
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

  dispose(): void {
    this.disposed = true
    this.activeTurns.clear()
    this.hintedPeers.clear()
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

export type { ProactiveBridgeMode }
