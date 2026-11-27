import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, type ConnectionSummary, type IncomingAttachment, type Tool } from '@coworker/core'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

export interface ClientToolCall {
  id: string
  name: string
  arguments: string
}

export interface OpenAICompletion {
  kind: 'stop' | 'tool_calls'
  content: string | null
  toolCalls: ClientToolCall[]
  timedOut: boolean
  usage: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

export interface OpenAIStreamEvent {
  kind: 'delta' | 'stop' | 'tool_calls' | 'timeout'
  content?: string
  toolCalls?: ClientToolCall[]
}

export class BusyError extends Error {
  constructor(readonly reason: 'turn' | 'tools') {
    super(reason)
    this.name = 'BusyError'
  }
}

export class OpenAITurn {
  readonly participantId: string
  readonly conversationId: string
  readonly catalog: Map<string, Record<string, unknown>>
  readonly timeoutMs: number
  readonly stream: boolean
  readonly completion: Promise<OpenAICompletion>

  private resolveCompletion!: (val: OpenAICompletion) => void
  private completed = false
  private closed = false
  private readonly parts: string[] = []
  private readonly pendingClientCalls: ClientToolCall[] = []
  private readonly eventQueue: OpenAIStreamEvent[] = []
  private readonly eventWaiters: Array<() => void> = []
  private readonly deadlineMs: number
  private promptTokens = 0
  private completionTokens = 0

  constructor(options: {
    participantId: string
    conversationId: string
    catalog?: Map<string, Record<string, unknown>>
    timeoutMs: number
    stream: boolean
  }) {
    this.participantId = options.participantId
    this.conversationId = options.conversationId
    this.catalog = options.catalog ?? new Map()
    this.timeoutMs = options.timeoutMs
    this.stream = options.stream
    this.deadlineMs = Date.now() + options.timeoutMs
    this.completion = new Promise<OpenAICompletion>((resolve) => {
      this.resolveCompletion = resolve
    })
  }

  get inFlight(): boolean {
    return !this.completed && !this.closed
  }

  get pendingCalls(): readonly ClientToolCall[] {
    return this.pendingClientCalls
  }

  addUsage(inputTokens: number, outputTokens: number): void {
    this.promptTokens += Math.max(0, inputTokens)
    this.completionTokens += Math.max(0, outputTokens)
  }

  private currentUsage() {
    return {
      prompt_tokens: this.promptTokens,
      completion_tokens: this.completionTokens,
      total_tokens: this.promptTokens + this.completionTokens,
    }
  }

  private pushEvent(evt: OpenAIStreamEvent): void {
    if (!this.stream) return
    this.eventQueue.push(evt)
    for (const wake of this.eventWaiters.splice(0, this.eventWaiters.length)) {
      wake()
    }
  }

  pushMessage(message: string): boolean {
    if (this.closed || this.completed) return false
    if (message) {
      this.parts.push(message)
      this.pushEvent({ kind: 'delta', content: message })
    }
    return true
  }

  fulfillStop(message = ''): boolean {
    if (this.closed || this.completed) return false
    if (message) {
      this.parts.push(message)
      this.pushEvent({ kind: 'delta', content: message })
    }
    this.completed = true
    this.resolveCompletion({
      kind: 'stop',
      content: this.parts.join(''),
      toolCalls: [],
      timedOut: false,
      usage: this.currentUsage(),
    })
    this.pushEvent({ kind: 'stop' })
    return true
  }

  registerClientCall(name: string, args: Record<string, unknown>): ClientToolCall {
    if (!this.catalog.has(name)) {
      throw new Error(tr('tool_result.client_tool.unknown_name', { name }))
    }
    const call: ClientToolCall = {
      id: `call_${randomBytes(6).toString('hex')}`,
      name,
      arguments: JSON.stringify(args),
    }
    this.pendingClientCalls.push(call)
    return call
  }

  flushToolCalls(): void {
    if (this.completed || this.closed || this.pendingClientCalls.length === 0) return
    this.completed = true
    const calls = [...this.pendingClientCalls]
    this.resolveCompletion({
      kind: 'tool_calls',
      content: null,
      toolCalls: calls,
      timedOut: false,
      usage: this.currentUsage(),
    })
    this.pushEvent({ kind: 'tool_calls', toolCalls: calls })
  }

  expire(): void {
    this.closed = true
    if (!this.completed) {
      this.completed = true
      this.resolveCompletion({
        kind: 'stop',
        content: '',
        toolCalls: [],
        timedOut: true,
        usage: this.currentUsage(),
      })
      this.pushEvent({ kind: 'timeout' })
    }
  }

  async *iterEvents(signal?: AbortSignal): AsyncGenerator<OpenAIStreamEvent> {
    while (true) {
      if (this.eventQueue.length > 0) {
        const evt = this.eventQueue.shift()!
        yield evt
        if (evt.kind === 'stop' || evt.kind === 'tool_calls' || evt.kind === 'timeout') {
          return
        }
        continue
      }
      if (signal?.aborted) {
        this.expire()
        return
      }
      const remaining = this.deadlineMs - Date.now()
      if (remaining <= 0) {
        this.expire()
        continue
      }
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, remaining)
        this.eventWaiters.push(finish)
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
  }
}

export class OpenAISessionTable {
  private readonly turns = new Map<string, OpenAITurn>()
  private readonly awaitingTools = new Map<string, OpenAITurn>()

  private key(participantId: string, conversationId: string): string {
    return `${participantId}\0${conversationId}`
  }

  getActive(participantId: string, conversationId: string): OpenAITurn | null {
    const k = this.key(participantId, conversationId)
    return this.turns.get(k) ?? this.awaitingTools.get(k) ?? null
  }

  pendingToolTurn(participantId: string, conversationId: string): OpenAITurn | null {
    return this.awaitingTools.get(this.key(participantId, conversationId)) ?? null
  }

  isAwaitingTools(participantId: string, conversationId: string): boolean {
    return this.awaitingTools.has(this.key(participantId, conversationId))
  }

  beginUserTurn(turn: OpenAITurn): void {
    const k = this.key(turn.participantId, turn.conversationId)
    if (this.awaitingTools.has(k)) throw new BusyError('tools')
    const cur = this.turns.get(k)
    if (cur && cur.inFlight) throw new BusyError('turn')
    this.turns.set(k, turn)
  }

  beginToolFollowup(turn: OpenAITurn, results: Record<string, string>): OpenAITurn {
    const k = this.key(turn.participantId, turn.conversationId)
    const pending = this.awaitingTools.get(k)
    if (!pending) throw new Error(tr('api.openai.tool_followup_unexpected'))
    const missing = pending.pendingCalls.map((c) => c.id).filter((id) => !(id in results))
    if (missing.length > 0) {
      throw new Error(tr('api.openai.tool_results_incomplete', { ids: missing.join(', ') }))
    }
    this.awaitingTools.delete(k)
    this.turns.set(k, turn)
    return pending
  }

  markAwaitingTools(turn: OpenAITurn): void {
    const k = this.key(turn.participantId, turn.conversationId)
    if (this.turns.get(k) === turn) this.turns.delete(k)
    this.awaitingTools.set(k, turn)
  }

  discard(turn: OpenAITurn): void {
    const k = this.key(turn.participantId, turn.conversationId)
    if (this.turns.get(k) === turn) this.turns.delete(k)
    if (this.awaitingTools.get(k) === turn) this.awaitingTools.delete(k)
  }

  inFlightFor(participantId: string): OpenAITurn[] {
    return [...this.turns.values()].filter((t) => t.participantId === participantId && t.inFlight)
  }

  allInFlight(): OpenAITurn[] {
    return [...this.turns.values()].filter((t) => t.inFlight)
  }
}

export function extractTurnUserMessages(
  messages: Array<{ role: string; content?: unknown }>,
): Array<{ role: string; content?: unknown }> {
  let start = 0
  for (let i = 0; i < messages.length; i += 1) {
    const role = messages[i]?.role
    if (role === 'assistant' || role === 'tool') start = i + 1
  }
  return messages.slice(start).filter((m) => m.role === 'user')
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (/^data:image\/(jpeg|png|gif|webp);base64,/i.test(trimmed)) return ''
    return trimmed
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b['type'] === 'text' || ('text' in b && b['type'] !== 'image_url')) {
        const text = String(b['text'] ?? '')
        if (text) parts.push(text)
      }
    }
    return parts.join('\n').trim()
  }
  return ''
}

export function extractTurnUserText(messages: Array<{ role: string; content?: unknown }>): string {
  return extractTurnUserMessages(messages)
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean)
    .join('\n\n')
}

export function extractTurnUserImages(
  messages: Array<{ role: string; content?: unknown }>,
): IncomingAttachment[] {
  const out: IncomingAttachment[] = []
  const dataUrlRe = /^data:(image\/(?:jpeg|png|gif|webp))(?:;charset=[^;]+)?;base64,(.+)$/i
  const extMap: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
  }
  const parseUrl = (url: string) => {
    const m = dataUrlRe.exec(url.trim())
    if (!m) return
    const mediaType = m[1]!.toLowerCase()
    const data = m[2]!.replace(/\s+/g, '')
    const idx = out.length + 1
    out.push({
      filename: `image-${idx}${extMap[mediaType] ?? '.png'}`,
      media_type: mediaType,
      saved_path: `inline://image-${idx}${extMap[mediaType] ?? '.png'}`,
      data,
    })
  }
  for (const msg of extractTurnUserMessages(messages)) {
    if (typeof msg.content === 'string') {
      parseUrl(msg.content)
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b['type'] === 'image_url') {
          const iu = b['image_url']
          if (typeof iu === 'string') parseUrl(iu)
          else if (
            iu &&
            typeof iu === 'object' &&
            typeof (iu as Record<string, unknown>)['url'] === 'string'
          ) {
            parseUrl(String((iu as Record<string, unknown>)['url']))
          }
        }
      }
    }
  }
  return out
}

export function catalogFromOpenAITools(
  tools?: Array<Record<string, unknown>> | null,
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  for (const item of tools ?? []) {
    const fn =
      item['type'] === 'function' && item['function'] && typeof item['function'] === 'object'
        ? (item['function'] as Record<string, unknown>)
        : item
    const name = String(fn['name'] ?? '').trim()
    if (name) map.set(name, fn)
  }
  return map
}

export function fingerprintOpenAIConversation(
  messages: Array<{ role: string; content?: unknown }>,
): string {
  const sys = messages.find((m) => m.role === 'system')
  const sysText = sys ? extractTextFromContent(sys.content) : ''
  const firstUser = messages.find((m) => m.role === 'user')
  const userText = firstUser ? extractTextFromContent(firstUser.content) : ''
  return createHash('sha256')
    .update(`${sysText}\n---\n${userText}`, 'utf8')
    .digest('hex')
    .slice(0, 16)
}

export interface OpenAIChannelOptions {
  timeoutMs?: number
  toolResultFoldChars?: number
  detailsDir?: string
  onInbound?: InboundHandler
}

/**
 * OpenAI-compatible HTTP channel matching Python `src/coworker/channels/openai/channel.py`:
 * holds HTTP requests via `OpenAITurn` waiters until the model calls
 * `communicate(..., extra={ end_turn: true })` or `call_client_tool(...)`.
 */
export class OpenAIChannel implements ChannelAdapter {
  readonly name = 'openai'
  readonly participantPrefix = 'openai:'
  readonly requiresKnownParticipant = false
  readonly sessions = new OpenAISessionTable()
  timeoutMs: number
  toolResultFoldChars: number

  private readonly detailsDir: string
  private inboundHandler: InboundHandler | null = null
  private running = true
  private readonly activity = new Map<string, { sent: string | null; received: string | null }>()

  constructor(options: OpenAIChannelOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 180_000
    this.toolResultFoldChars =
      typeof options.toolResultFoldChars === 'number' && options.toolResultFoldChars >= 1
        ? Math.trunc(options.toolResultFoldChars)
        : 2000
    this.detailsDir = options.detailsDir ?? path.join(os.tmpdir(), 'coworker-openai-details')
    this.inboundHandler = options.onInbound ?? null
  }

  setToolResultFoldChars(chars: number): void {
    if (Number.isFinite(chars) && chars >= 1) {
      this.toolResultFoldChars = Math.trunc(chars)
    }
  }

  setTimeoutSeconds(seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 1) {
      this.timeoutMs = Math.trunc(seconds) * 1000
    }
  }

  setInboundHandler(handler: InboundHandler | null): void {
    this.inboundHandler = handler
  }

  capabilitiesFor(): ChannelCapabilities {
    return {
      conversation_id: true,
      attachments: false,
      extra: true,
    }
  }

  agentInstructions(): string {
    return tr('prompt.channel.openai')
  }

  recordReceived(participantId: string): void {
    const cur = this.activity.get(participantId) ?? { sent: null, received: null }
    cur.received = new Date().toISOString()
    this.activity.set(participantId, cur)
  }

  private recordSent(participantId: string): void {
    const cur = this.activity.get(participantId) ?? { sent: null, received: null }
    cur.sent = new Date().toISOString()
    this.activity.set(participantId, cur)
  }

  listConnections(): ConnectionSummary[] {
    const out: ConnectionSummary[] = [
      {
        participant_id: 'openai:api',
        channel: this.name,
        kind: 'openai:token',
        display_name: tr('channel.openai.primary_name'),
        active: true,
        last_sent_at: this.activity.get('openai:api')?.sent ?? null,
        last_received_at: this.activity.get('openai:api')?.received ?? null,
      },
    ]
    for (const [pid, act] of this.activity.entries()) {
      if (pid === 'openai:api') continue
      out.push({
        participant_id: pid,
        channel: this.name,
        kind: 'openai:token',
        active: true,
        last_sent_at: act.sent,
        last_received_at: act.received,
      })
    }
    return out
  }

  async start(onInbound: InboundHandler): Promise<void> {
    this.inboundHandler = onInbound
    this.running = true
  }

  async stop(): Promise<void> {
    this.running = false
    for (const turn of this.sessions.allInFlight()) {
      turn.expire()
    }
  }

  status(): ChannelStatusSnapshot {
    return { name: this.name, running: this.running }
  }

  private wantsEndTurn(extra?: Record<string, unknown>): boolean {
    if (!extra) return false
    for (const key of ['end_turn', 'endTurn']) {
      if (!(key in extra)) continue
      const val = extra[key]
      if (val === true || val === 1) return true
      if (typeof val === 'string' && ['1', 'true', 'yes'].includes(val.trim().toLowerCase())) {
        return true
      }
    }
    return false
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    let conversationId = (message.conversation_id ?? '').trim()
    if (!conversationId) {
      const active = this.sessions.inFlightFor(message.participant_id)
      if (active.length === 1 && active[0]) {
        conversationId = active[0].conversationId
      } else if (active.length > 1) {
        throw new Error(tr('tool_result.communicate.openai_conversation_required'))
      } else {
        throw new Error(
          tr('tool_result.communicate.openai_no_waiter', { participant: message.participant_id }),
        )
      }
    }

    const turn = this.sessions.getActive(message.participant_id, conversationId)
    if (!turn || !turn.inFlight) {
      throw new Error(
        tr('tool_result.communicate.openai_no_waiter', { participant: message.participant_id }),
      )
    }

    if (this.wantsEndTurn(message.extra)) {
      if (!turn.fulfillStop(message.content)) {
        throw new Error(tr('tool_result.communicate.openai_late'))
      }
      this.recordSent(message.participant_id)
      return tr('tool_result.communicate.openai_ended', {
        participant: message.participant_id,
        conversation: conversationId,
      })
    }

    if (!turn.pushMessage(message.content)) {
      throw new Error(tr('tool_result.communicate.openai_late'))
    }
    this.recordSent(message.participant_id)
    return tr('tool_result.communicate.openai_updated', {
      participant: message.participant_id,
      conversation: conversationId,
    })
  }

  async startUserTurn(options: {
    participantId: string
    conversationId: string
    userText: string
    systemText?: string
    catalog?: Map<string, Record<string, unknown>>
    attachments?: IncomingAttachment[]
    stream: boolean
  }): Promise<OpenAITurn> {
    if (this.sessions.isAwaitingTools(options.participantId, options.conversationId)) {
      throw new BusyError('tools')
    }
    const turn = new OpenAITurn({
      participantId: options.participantId,
      conversationId: options.conversationId,
      catalog: options.catalog,
      timeoutMs: this.timeoutMs,
      stream: options.stream,
    })
    this.sessions.beginUserTurn(turn)

    const bodyParts: string[] = []
    if (options.systemText?.trim()) {
      bodyParts.push(tr('channel.openai.request_system', { text: options.systemText.trim() }))
    }
    if (options.catalog && options.catalog.size > 0) {
      bodyParts.push(
        tr('channel.openai.client_tools', {
          tools: JSON.stringify([...options.catalog.values()], null, 2),
        }),
      )
    }
    if (options.userText) bodyParts.push(options.userText)

    this.recordReceived(options.participantId)
    await this.inboundHandler?.({
      channel: this.name,
      participant_id: options.participantId,
      conversation_id: options.conversationId,
      content: bodyParts.join('\n\n'),
      attachments: options.attachments,
    })
    return turn
  }

  async openUserTurn(options: {
    participantId: string
    conversationId: string
    userText: string
    systemText?: string
    catalog?: Map<string, Record<string, unknown>>
    attachments?: IncomingAttachment[]
    signal?: AbortSignal
  }): Promise<OpenAICompletion> {
    const turn = await this.startUserTurn({ ...options, stream: false })
    return this.awaitTurn(turn, options.signal)
  }

  async startToolFollowup(options: {
    participantId: string
    conversationId: string
    results: Record<string, string>
    stream: boolean
  }): Promise<OpenAITurn> {
    const prev = this.sessions.pendingToolTurn(options.participantId, options.conversationId)
    const turn = new OpenAITurn({
      participantId: options.participantId,
      conversationId: options.conversationId,
      catalog: prev?.catalog,
      timeoutMs: this.timeoutMs,
      stream: options.stream,
    })
    const pending = this.sessions.beginToolFollowup(turn, options.results)
    const items = pending.pendingCalls
      .map((call) => {
        const content = options.results[call.id] ?? ''
        if (content.length <= this.toolResultFoldChars) {
          return tr('channel.openai.tool_result_item', {
            call_id: call.id,
            name: call.name,
            content,
          })
        }
        const safeName = call.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'tool'
        const digest = createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12)
        mkdirSync(this.detailsDir, { recursive: true })
        const detailPath = path.join(this.detailsDir, `tool-result-${safeName}-${digest}.txt`)
        writeFileSync(detailPath, content, 'utf8')
        return tr('channel.openai.tool_result_item_folded', {
          call_id: call.id,
          name: call.name,
          limit: this.toolResultFoldChars,
          path: detailPath,
          head: content.slice(0, 400),
        })
      })
      .join('\n\n')
    this.recordReceived(options.participantId)
    await this.inboundHandler?.({
      channel: this.name,
      participant_id: options.participantId,
      conversation_id: options.conversationId,
      content: tr('channel.openai.tool_results', { items }),
    })
    return turn
  }

  async openToolFollowup(options: {
    participantId: string
    conversationId: string
    results: Record<string, string>
    signal?: AbortSignal
  }): Promise<OpenAICompletion> {
    const turn = await this.startToolFollowup({ ...options, stream: false })
    return this.awaitTurn(turn, options.signal)
  }

  settleTurn(turn: OpenAITurn, completion?: OpenAICompletion): void {
    if (completion && completion.kind === 'tool_calls' && !completion.timedOut) {
      this.sessions.markAwaitingTools(turn)
    } else {
      this.sessions.discard(turn)
    }
  }

  async awaitTurn(turn: OpenAITurn, signal?: AbortSignal): Promise<OpenAICompletion> {
    let timer: NodeJS.Timeout | null = null
    const onAbort = () => turn.expire()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      timer = setTimeout(() => turn.expire(), this.timeoutMs)
      const completion = await turn.completion
      this.settleTurn(turn, completion)
      return completion
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export function createClientTool(
  channel: OpenAIChannel,
  nativeToolNames: () => Set<string> = () => new Set(),
): Tool {
  return {
    definition: {
      name: 'call_client_tool',
      description:
        '调用 OpenAI 兼容请求中客户端提供的工具。结果将在下一轮 HTTP 请求作为入站消息到达。',
      parameters: {
        type: 'object',
        properties: {
          participant_id: { type: 'string', description: 'OpenAI 通信对象 ID（openai:...）' },
          conversation_id: { type: 'string', description: '会话窗口 ID' },
          name: { type: 'string', description: '客户端工具名' },
          arguments: { type: 'object', description: '工具参数对象' },
        },
        required: ['participant_id', 'name'],
      },
    },
    async execute(args) {
      const name = String(args['name'] ?? '').trim()
      if (!name) throw new Error(tr('tool_result.client_tool.needs_name'))
      const participantId = String(args['participant_id'] ?? '').trim()
      if (!participantId.startsWith('openai:')) {
        throw new Error(tr('tool_result.client_tool.not_openai', { participant: participantId }))
      }
      if (nativeToolNames().has(name)) {
        throw new Error(tr('tool_result.client_tool.native_name', { name }))
      }
      let conversationId =
        typeof args['conversation_id'] === 'string' ? args['conversation_id'].trim() : ''
      if (!conversationId) {
        const active = channel.sessions.inFlightFor(participantId)
        if (active.length === 1 && active[0]) {
          conversationId = active[0].conversationId
        } else if (active.length > 1) {
          throw new Error(tr('tool_result.client_tool.conversation_required'))
        } else {
          throw new Error(tr('tool_result.client_tool.no_waiter'))
        }
      }
      const turn = channel.sessions.getActive(participantId, conversationId)
      if (!turn || !turn.inFlight) {
        throw new Error(tr('tool_result.client_tool.no_waiter'))
      }
      const toolArgs =
        args['arguments'] &&
        typeof args['arguments'] === 'object' &&
        !Array.isArray(args['arguments'])
          ? (args['arguments'] as Record<string, unknown>)
          : {}
      const call = turn.registerClientCall(name, toolArgs)
      turn.flushToolCalls()
      return tr('tool_result.client_tool.dispatched', { name, call_id: call.id })
    },
  }
}
