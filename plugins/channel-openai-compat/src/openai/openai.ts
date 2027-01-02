import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  tr as trCore,
  type ConnectionSummary,
  type IncomingAttachment,
  type Tool,
} from '@coworker/core'
import { localizeOpenAiCompatTool, trOpenAiCompat } from '../i18n.js'

const tr = trOpenAiCompat
import type { ChannelRuntimeContext } from '@coworker/channel-contracts'
import { DetailStore } from '@coworker/channels'
import {
  imageAttachmentsFromMessages,
  inlineAttachment,
  isImageUserFollowup,
  isInlineAttachment,
  lastUserMessage,
  persistInlineAttachment,
  toolCallIdsFromMessages,
  trailingToolMessages,
  turnUserMessages,
  type OpenAIMessageLike,
} from './openaiImages.js'
import {
  OpenAIConversationResolver,
  openAIMessageText,
  type ResolverTurnLike,
} from './openaiConversation.js'
import {
  OpenAIPromptPins,
  foldKey,
  headLines,
  type OpenAIShortTermLike,
} from './openaiPromptPins.js'
import {
  CONTROL_PARTICIPANT_ID,
  PRIMARY_PARTICIPANT_ID,
  PRIMARY_TOKEN_NAME,
  InMemoryExtraTokenStore,
  participantIdForTokenName,
  tokenNameFromParticipant,
  validateTokenName,
  type ExtraTokenStore,
} from './openaiTokens.js'
import type {
  ChannelCapabilities,
  InboundHandler,
  OutboundChannelMessage,
} from '@coworker/channels'

interface ControlResult {
  content: string
  isError: boolean
}

function controlError(content: string): ControlResult {
  return { content, isError: true }
}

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
  private expectedClientCallCount = 0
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

  /** Client calls the current agent batch still has to register before the turn is returned. */
  get expectedClientCalls(): number {
    return this.expectedClientCallCount
  }

  get pendingCalls(): readonly ClientToolCall[] {
    return this.pendingClientCalls
  }

  /**
   * Announce how many client calls one agent batch will register on this turn
   * (Python `prepare_client_calls`). The turn is only returned once that many
   * calls are registered, so a batch of `call_client_tool` is dispatched whole.
   */
  prepareClientCalls(count: number): void {
    this.expectedClientCallCount = Math.max(0, Math.trunc(count))
  }

  /**
   * One call of the announced batch could not be registered (unknown client
   * tool, a native name). Stop waiting for it so the turn cannot hang.
   */
  abandonExpectedClientCall(): void {
    if (this.expectedClientCallCount <= 0) return
    this.expectedClientCallCount -= 1
    if (this.pendingClientCalls.length >= this.expectedClientCallCount) this.flushToolCalls()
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
      throw new Error(trOpenAiCompat('tool_result.client_tool.unknown_name', { name }))
    }
    const call: ClientToolCall = {
      id: `call_${randomBytes(6).toString('hex')}`,
      name,
      arguments: JSON.stringify(args),
    }
    this.pendingClientCalls.push(call)
    // Hold the turn until the whole announced batch is registered.
    if (
      this.expectedClientCallCount > 0 &&
      this.pendingClientCalls.length >= this.expectedClientCallCount
    ) {
      this.flushToolCalls()
    }
    return call
  }

  flushToolCalls(): void {
    if (this.completed || this.closed || this.pendingClientCalls.length === 0) return
    this.expectedClientCallCount = 0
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

  /** Live turns (in flight or waiting for client tool results) as the conversation resolver sees them. */
  allActive(): ResolverTurnLike[] {
    const seen = new Set<OpenAITurn>()
    const turns = [...this.turns.values(), ...this.awaitingTools.values()]
    return turns
      .filter((turn) => {
        if (seen.has(turn)) return false
        seen.add(turn)
        return true
      })
      .map((turn) => ({
        participantId: turn.participantId,
        conversationId: turn.conversationId,
        pendingCallIds: turn.pendingCalls.map((call) => call.id),
        inFlight: turn.inFlight,
      }))
  }
}

/**
 * User messages that belong to the current inbound turn.
 *
 * After any assistant/tool history, only the trailing user messages are new.
 * On the first request (no assistant/tool yet), every user message is new;
 * clients such as ZCode often put harness context in extra opening user
 * messages before the actual question.
 */
export function extractTurnUserMessages(
  messages: Array<{ role: string; content?: unknown }>,
): Array<{ role: string; content?: unknown }> {
  return turnUserMessages(messages)
}

/** Text of a message's `text` parts. A bare data-URL image has no text. */
export function extractTextFromContent(content: unknown): string {
  return openAIMessageText({ role: 'user', content })
}

export function extractTurnUserText(messages: Array<{ role: string; content?: unknown }>): string {
  return extractTurnUserMessages(messages)
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean)
    .join('\n\n')
}

/** Text of the last user message, if any. */
export function lastUserText(messages: OpenAIMessageLike[]): string {
  const last = lastUserMessage(messages)
  return last ? openAIMessageText(last) : ''
}

/**
 * Images of the current turn's user messages, validated (Python
 * `turn_user_image_attachments`): at most 5 per request, at most 20 MiB each,
 * JPEG/PNG/GIF/WebP only, and the Base64 must be well formed. They are not on
 * disk yet; the channel writes them when the turn starts.
 */
export function extractTurnUserImages(messages: OpenAIMessageLike[]): IncomingAttachment[] {
  return imageAttachmentsFromMessages(turnUserMessages(messages)).map(inlineAttachment)
}

/** Images carried by the trailing `tool` messages of a tool follow-up request. */
export function extractToolMessageImages(messages: OpenAIMessageLike[]): IncomingAttachment[] {
  return imageAttachmentsFromMessages(trailingToolMessages(messages)).map(inlineAttachment)
}

/** Every `tool_call_id` and assistant `tool_calls[].id` mentioned by the messages. */
export function toolCallIds(messages: OpenAIMessageLike[]): Set<string> {
  return toolCallIdsFromMessages(messages)
}

/**
 * Window id for a request that omitted `conversation_id`, for callers that
 * cannot reach the channel: the first request hashes its system text plus
 * every user message, and later turns of the same chat keep that id.
 *
 * The origins live in this module, so callers that only have the messages keep
 * continuity. The channel method `resolveImplicitConversationId` additionally
 * matches a request to its in-flight turn.
 */
const legacyResolver = new OpenAIConversationResolver()

export function fingerprintOpenAIConversation(messages: OpenAIMessageLike[]): string {
  return legacyResolver.resolve('', messages)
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

export interface OpenAIChannelOptions {
  timeoutMs?: number
  toolResultFoldChars?: number
  detailsDir?: string
  onInbound?: InboundHandler
  /**
   * Extra communication tokens behind `openai:control`. Without one the channel
   * keeps a private in-memory store that is not linked to HTTP authentication,
   * so it lists tokens but refuses to issue, rotate, or revoke them.
   */
  extraTokens?: ExtraTokenStore
  /** Persona store used when an issued token names a `person_id` or `person` to bind. */
  personStore?: OpenAIPersonStoreLike
  /**
   * Short-term memory that carries each window's `system` and `tools` as
   * system-managed pins. Without it they are rendered into the inbound text.
   */
  shortTerm?: OpenAIShortTermLike | null
  /** Where images sent as Base64 are written; defaults to a folder in the OS temp dir. */
  attachmentsDir?: string
}

/** The part of core's `PersonStore` the control address needs for binding. */
export interface OpenAIPersonStoreLike {
  list(): Array<{ person_id: string; display_name: string }>
  get(personId: string): { person_id: string; display_name: string } | null
  bind(options: { participantId: string; channel?: string; personId?: string; name?: string }): {
    person: { person_id: string; display_name: string }
    created: boolean
  }
}

/**
 * OpenAI-compatible HTTP channel matching Python `src/coworker/channels/openai/channel.py`:
 * holds HTTP requests via `OpenAITurn` waiters until the model calls
 * `communicate(..., extra={ end_turn: true })` or `call_client_tool(...)`,
 * and manages extra communication tokens through `openai:control`.
 */
export class OpenAIChannel {
  readonly name = 'openai'
  readonly participantPrefix = 'openai:'
  /**
   * Only the control address, the primary token, an extra token, or a holder
   * the HTTP layer admitted may be written to (Python
   * `OpenAIChannel.requires_known_participant`).
   */
  readonly requiresKnownParticipant = true
  readonly sessions = new OpenAISessionTable()
  timeoutMs: number
  toolResultFoldChars: number

  private readonly details: DetailStore
  private attachmentsDir: string
  private extras: ExtraTokenStore
  private personStore: OpenAIPersonStoreLike | null
  private shortTerm: OpenAIShortTermLike | null
  private readonly resolver = new OpenAIConversationResolver()
  private readonly promptPins: OpenAIPromptPins
  private inboundHandler: InboundHandler | null = null
  private running = true
  /** Last-send / last-receive times per participant (in memory, like Python's OpenAI channel). */
  private context: ChannelRuntimeContext | null = null
  /** Token holders the HTTP layer authenticated for at least one turn. */
  private readonly seenParticipants = new Set<string>()

  constructor(options: OpenAIChannelOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 180_000
    this.toolResultFoldChars =
      typeof options.toolResultFoldChars === 'number' && options.toolResultFoldChars >= 1
        ? Math.trunc(options.toolResultFoldChars)
        : 2000
    this.details = new DetailStore(
      options.detailsDir ?? path.join(os.tmpdir(), 'coworker-openai-details'),
    )
    this.attachmentsDir =
      options.attachmentsDir ?? path.join(os.tmpdir(), 'coworker-openai-attachments')
    this.inboundHandler = options.onInbound ?? null
    this.extras = options.extraTokens ?? new InMemoryExtraTokenStore()
    this.personStore = options.personStore ?? null
    this.shortTerm = options.shortTerm ?? null
    this.promptPins = new OpenAIPromptPins({
      shortTerm: () => this.shortTerm,
      details: this.details,
    })
  }

  /** Carry each window's `system` and `tools` as pins in this short-term memory. */
  setShortTerm(store: OpenAIShortTermLike | null): void {
    this.promptPins.releaseAll()
    this.shortTerm = store
  }

  /** Folder where request images are written. */
  setAttachmentsDir(dir: string): void {
    this.attachmentsDir = dir
  }

  /** Pin ids of the request slices some window currently holds (diagnostics, tests). */
  livePromptPins(): { slices: string[]; pointers: string[] } {
    return {
      slices: this.promptPins.liveSlicePinIds(),
      pointers: this.promptPins.livePointerPinIds(),
    }
  }

  /** Link the extra-token store (normally the live communication-token registry). */
  setExtraTokenStore(store: ExtraTokenStore): void {
    this.extras = store
  }

  setPersonStore(store: OpenAIPersonStoreLike | null): void {
    this.personStore = store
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

  capabilitiesFor(participantId?: string): ChannelCapabilities {
    if (participantId === CONTROL_PARTICIPANT_ID) {
      return { conversation_id: false, attachments: false, extra: true, progress: false }
    }
    return {
      conversation_id: true,
      attachments: false,
      extra: true,
    }
  }

  resolveParticipant(participantId: string): string | null {
    if (participantId === CONTROL_PARTICIPANT_ID) return participantId
    const name = tokenNameFromParticipant(participantId)
    if (name === PRIMARY_TOKEN_NAME) return PRIMARY_PARTICIPANT_ID
    if (name && this.extras.has(name)) return participantIdForTokenName(name)
    return null
  }

  knownParticipantIds(): string[] {
    return [
      CONTROL_PARTICIPANT_ID,
      PRIMARY_PARTICIPANT_ID,
      ...this.extras.names().map((name) => participantIdForTokenName(name)),
      ...this.seenParticipants,
    ]
  }

  recordReceived(participantId: string): void {
    this.context?.activity.recordReceived(participantId)
  }

  private recordSent(participantId: string): void {
    this.context?.activity.recordSent(participantId)
  }

  private noteParticipant(participantId: string): void {
    if (participantId !== CONTROL_PARTICIPANT_ID && participantId !== PRIMARY_PARTICIPANT_ID) {
      this.seenParticipants.add(participantId)
    }
  }

  /** The control address, the primary token, every extra token, and any holder seen in a turn. */
  listConnections(): ConnectionSummary[] {
    const activityOf = (participantId: string) =>
      this.context?.activity.get(participantId) ?? {
        last_sent_at: null,
        last_received_at: null,
      }
    const out: ConnectionSummary[] = [
      {
        participant_id: CONTROL_PARTICIPANT_ID,
        channel: this.name,
        kind: 'openai:control',
        display_name: tr('channel.openai.control_name'),
        active: true,
      },
      {
        participant_id: PRIMARY_PARTICIPANT_ID,
        channel: this.name,
        kind: 'openai:token',
        display_name: tr('channel.openai.primary_name'),
        active: true,
        ...activityOf(PRIMARY_PARTICIPANT_ID),
      },
    ]
    const listed = new Set<string>([CONTROL_PARTICIPANT_ID, PRIMARY_PARTICIPANT_ID])
    for (const name of this.extras.names()) {
      const participantId = participantIdForTokenName(name)
      listed.add(participantId)
      out.push({
        participant_id: participantId,
        channel: this.name,
        kind: 'openai:token',
        display_name: tr('channel.openai.token_name', { name }),
        active: true,
        ...activityOf(participantId),
      })
    }
    // A holder the HTTP layer admitted before its token reached this store.
    for (const participantId of this.seenParticipants) {
      if (listed.has(participantId)) continue
      out.push({
        participant_id: participantId,
        channel: this.name,
        kind: 'openai:token',
        display_name: tr('channel.openai.token_name', {
          name: tokenNameFromParticipant(participantId) ?? participantId,
        }),
        active: true,
        ...activityOf(participantId),
      })
    }
    return out
  }

  private stopped = false

  async start(context: ChannelRuntimeContext): Promise<void> {
    this.context = context
    const onInbound = (msg: Parameters<ChannelRuntimeContext['publishInbound']>[0]) =>
      context.publishInbound(msg)
    this.stopped = false
    this.inboundHandler = onInbound
    this.running = true
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.running = false
    this.inboundHandler = null
    for (const turn of this.sessions.allInFlight()) {
      turn.expire()
    }
    this.promptPins.releaseAll()
  }

  status(): { name: string; running: boolean; health: 'healthy' | 'stopped' } {
    return { name: this.name, running: this.running, health: this.running ? 'healthy' : 'stopped' }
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
    if (message.participant_id === CONTROL_PARTICIPANT_ID) {
      const result = await this.control(message.extra)
      if (result.isError) throw new Error(result.content)
      return result.content
    }
    this.noteParticipant(message.participant_id)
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

  // ---- `openai:control` extra-token actions (Python `_control`) ----

  private async control(extra?: Record<string, unknown>): Promise<ControlResult> {
    const action = String(extra?.['action'] ?? '').trim()
    switch (action) {
      case 'issue':
        return this.controlIssue(extra ?? {})
      case 'rotate':
        return this.controlRotate(extra ?? {})
      case 'revoke':
        return this.controlRevoke(extra ?? {})
      case 'list':
        return this.controlList()
      default:
        return controlError(tr('tool_result.communicate.openai_control_action', { action }))
    }
  }

  /** Writing tokens needs a store linked to HTTP authentication; refuse to hand out dead secrets. */
  private requireWritableStore(): ControlResult | null {
    return this.extras.writable
      ? null
      : controlError(tr('tool_result.communicate.openai_control_unavailable'))
  }

  private async controlIssue(extra: Record<string, unknown>): Promise<ControlResult> {
    const unwired = this.requireWritableStore()
    if (unwired) return unwired
    let name: string
    try {
      name = validateTokenName(String(extra['name'] ?? ''))
    } catch (err) {
      return controlError(err instanceof Error ? err.message : String(err))
    }
    if (this.extras.has(name)) {
      return controlError(tr('tool_result.communicate.openai_token_exists', { name }))
    }
    let secret: string
    try {
      secret = await this.extras.issue(name)
    } catch (err) {
      return controlError(err instanceof Error ? err.message : String(err))
    }
    const participantId = participantIdForTokenName(name)
    const bind = await this.bindToken(extra, participantId)
    return {
      isError: false,
      content: tr('tool_result.communicate.openai_issued', {
        name,
        participant: participantId,
        token: secret,
        bind,
      }),
    }
  }

  private async controlRotate(extra: Record<string, unknown>): Promise<ControlResult> {
    const unwired = this.requireWritableStore()
    if (unwired) return unwired
    let name: string
    try {
      name = validateTokenName(String(extra['name'] ?? ''))
    } catch (err) {
      return controlError(err instanceof Error ? err.message : String(err))
    }
    try {
      const token = await this.extras.rotate(name)
      return {
        isError: false,
        content: tr('tool_result.communicate.openai_rotated', {
          name,
          participant: participantIdForTokenName(name),
          token,
        }),
      }
    } catch {
      return controlError(tr('tool_result.communicate.openai_token_missing', { name }))
    }
  }

  private async controlRevoke(extra: Record<string, unknown>): Promise<ControlResult> {
    const unwired = this.requireWritableStore()
    if (unwired) return unwired
    let name: string
    try {
      name = validateTokenName(String(extra['name'] ?? ''))
    } catch (err) {
      return controlError(err instanceof Error ? err.message : String(err))
    }
    try {
      await this.extras.revoke(name)
    } catch {
      return controlError(tr('tool_result.communicate.openai_token_missing', { name }))
    }
    return {
      isError: false,
      content: tr('tool_result.communicate.openai_revoked', {
        name,
        participant: participantIdForTokenName(name),
      }),
    }
  }

  private controlList(): ControlResult {
    const names = this.extras.names()
    if (names.length === 0) {
      return {
        isError: false,
        content: tr('tool_result.communicate.openai_token_list_empty'),
      }
    }
    return {
      isError: false,
      content: tr('tool_result.communicate.openai_token_list', {
        items: names.map((name) => `- ${name}: ${participantIdForTokenName(name)}`).join('\n'),
      }),
    }
  }

  /** Bind a freshly issued holder to a person when the request names one (Python `_maybe_bind`). */
  private async bindToken(extra: Record<string, unknown>, participantId: string): Promise<string> {
    const personId = String(extra['person_id'] ?? '').trim()
    const name = String(extra['person'] ?? '').trim()
    if (!personId && !name) return tr('tool_result.communicate.openai_unbound')
    const store = this.personStore
    if (!store) return tr('tool_result.communicate.openai_persona_disabled')
    let created = false
    let person: { person_id: string; display_name: string } | null
    if (personId) {
      person = store.get(personId)
      if (!person) return trCore('tool_result.persona.person_missing', { person_id: personId })
      store.bind({ participantId, channel: this.name, personId })
    } else {
      const display = (name ?? '').trim()
      const existing = store
        .list()
        .find((p) => p.display_name.trim().toLowerCase() === display.toLowerCase())
      if (existing) {
        store.bind({ participantId, channel: this.name, personId: existing.person_id })
        person = existing
      } else {
        const made = store.bind({ participantId, channel: this.name, name: display })
        person = made.person
        created = made.created
      }
    }
    const display = person.display_name || person.person_id
    return created
      ? tr('tool_result.communicate.openai_bound_created', {
          name: display,
          person_id: person.person_id,
          participant: participantId,
        })
      : tr('tool_result.communicate.openai_bound', {
          name: display,
          person_id: person.person_id,
          participant: participantId,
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
    if (this.stopped) {
      throw new Error('OpenAI-compatible channel has been stopped')
    }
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
    this.noteParticipant(options.participantId)

    // With short-term memory the request's `system` and `tools` live on pins
    // that are injected once and shared across windows; otherwise they are
    // rendered into the inbound text on every turn.
    const pinned = this.promptPins.syncWindow(
      options.participantId,
      options.conversationId,
      (options.systemText ?? '').trim(),
      options.catalog ?? new Map(),
    )
    const bodyParts: string[] = []
    if (!pinned) {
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
    }
    if (options.userText) bodyParts.push(options.userText)

    this.recordReceived(options.participantId)
    await this.inboundHandler?.({
      channel: this.name,
      participant_id: options.participantId,
      conversation_id: options.conversationId,
      content: bodyParts.join('\n\n'),
      attachments: this.persistAttachments(options.attachments),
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

  /**
   * Continue a window with the results of its client tool calls (Python
   * `start_tool_followup`).
   *
   * Final signature, for the HTTP layer:
   * `startToolFollowup({ participantId, conversationId, results, stream, attachments? })`.
   *
   * `results` maps each pending call id to its result text; `attachments`
   * carries images the client sent along (in `tool` messages, or in the user
   * message of an image follow-up) and they reach the agent with the results.
   * Images that are still only Base64 are written to the attachments folder.
   */
  async startToolFollowup(options: {
    participantId: string
    conversationId: string
    results: Record<string, string>
    stream: boolean
    attachments?: IncomingAttachment[]
  }): Promise<OpenAITurn> {
    if (this.stopped) {
      throw new Error('OpenAI-compatible channel has been stopped')
    }
    const prev = this.sessions.pendingToolTurn(options.participantId, options.conversationId)
    const turn = new OpenAITurn({
      participantId: options.participantId,
      conversationId: options.conversationId,
      catalog: prev?.catalog,
      timeoutMs: this.timeoutMs,
      stream: options.stream,
    })
    const pending = this.sessions.beginToolFollowup(turn, options.results)
    this.noteParticipant(options.participantId)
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
        // The full result goes to a detail file the agent can read on demand;
        // the store bounds the folder to 200 files and 7 days.
        const detailPath = this.details.writeDetail(
          foldKey(`tool-result-${call.name}`, content),
          content,
        )
        return tr('channel.openai.tool_result_item_folded', {
          call_id: call.id,
          name: call.name,
          limit: this.toolResultFoldChars,
          path: detailPath,
          head: headLines(content, 400),
        })
      })
      .join('\n\n')
    this.recordReceived(options.participantId)
    await this.inboundHandler?.({
      channel: this.name,
      participant_id: options.participantId,
      conversation_id: options.conversationId,
      content: tr('channel.openai.tool_results', { items }),
      attachments: this.persistAttachments(options.attachments),
    })
    return turn
  }

  async openToolFollowup(options: {
    participantId: string
    conversationId: string
    results: Record<string, string>
    signal?: AbortSignal
    attachments?: IncomingAttachment[]
  }): Promise<OpenAICompletion> {
    const turn = await this.startToolFollowup({ ...options, stream: false })
    return this.awaitTurn(turn, options.signal)
  }

  /**
   * Results for a client that answered the pending client-tool round with a
   * user message carrying images (Python `_is_image_user_followup`), or `null`
   * when the request is not such a follow-up. The HTTP layer feeds the result
   * to `startToolFollowup` instead of starting a new turn (which would be busy).
   */
  imageUserFollowup(
    participantId: string,
    conversationId: string,
    messages: OpenAIMessageLike[],
  ): { results: Record<string, string>; attachments: IncomingAttachment[] } | null {
    const pending = this.sessions.pendingToolTurn(participantId, conversationId)
    if (!pending) return null
    const pendingIds = new Set(pending.pendingCalls.map((call) => call.id))
    if (!isImageUserFollowup(messages, pendingIds)) return null
    const text = lastUserText(messages)
    const results: Record<string, string> = {}
    for (const call of pending.pendingCalls) results[call.id] = text
    const last = lastUserMessage(messages)
    if (Object.keys(results).length === 0 || !last) return null
    return {
      results,
      attachments: imageAttachmentsFromMessages([last]).map(inlineAttachment),
    }
  }

  /**
   * Window id for a request that omitted `conversation_id`
   * (Python `resolve_implicit_conversation_id`).
   */
  resolveImplicitConversationId(participantId: string, messages: OpenAIMessageLike[]): string {
    return this.resolver.resolve(participantId, messages, this.sessions.allActive())
  }

  /** Write request images that are still only Base64 to the attachments folder. */
  private persistAttachments(attachments?: IncomingAttachment[]): IncomingAttachment[] | undefined {
    if (!attachments || attachments.length === 0) return attachments
    const out = attachments.map((attachment) =>
      isInlineAttachment(attachment)
        ? persistInlineAttachment(attachment, this.attachmentsDir)
        : attachment,
    )
    return out
  }

  settleTurn(turn: OpenAITurn, completion?: OpenAICompletion): void {
    if (completion && completion.kind === 'tool_calls' && !completion.timedOut) {
      this.sessions.markAwaitingTools(turn)
    } else {
      this.sessions.discard(turn)
      // The HTTP turn ended: drop the window's pins, unless a tool round-trip
      // of another window still needs the same slices.
      this.promptPins.releaseWindow(turn.participantId, turn.conversationId)
    }
  }

  /**
   * Announce a batch of client calls for one window (Python `prepare_client_tool_batch`).
   *
   * Without a window id the single in-flight turn of the participant is used;
   * with zero or several candidates nothing is announced and calls keep the
   * immediate-flush behavior.
   */
  prepareClientToolBatch(participantId: string, conversationId: string, count: number): void {
    let resolved = conversationId.trim()
    if (!resolved) {
      const active = this.sessions.inFlightFor(participantId)
      if (active.length === 1 && active[0]) {
        resolved = active[0].conversationId
      } else {
        return
      }
    }
    const turn = this.sessions.getActive(participantId, resolved)
    if (turn?.inFlight) turn.prepareClientCalls(count)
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

/** One tool call as the agent loop hands a batch to `prepareBatch`. */
export interface BatchToolCallLike {
  name: string
  arguments?: Record<string, unknown>
}

/**
 * A `Tool` that is told how many calls the agent loop is about to execute in
 * one batch, before any of them runs (Python `Tool.prepare_batch`).
 *
 * It is a structural extension: the core `Tool` interface stays untouched and
 * the hook is optional.
 */
export interface BatchAwareTool extends Tool {
  prepareBatch?(calls: ReadonlyArray<BatchToolCallLike>): void
}

/**
 * Offer a batch of tool calls to every tool in `tools` that defines
 * `prepareBatch` (Python `ToolRegistry.prepare_batch`). Call it right before
 * the batch is executed.
 */
export function prepareToolBatch(
  tools: { get(name: string): unknown },
  calls: ReadonlyArray<BatchToolCallLike>,
): void {
  const visited = new Set<string>()
  for (const call of calls) {
    if (visited.has(call.name)) continue
    visited.add(call.name)
    const tool = tools.get(call.name) as BatchAwareTool | undefined
    tool?.prepareBatch?.(calls)
  }
}

function clientToolBatchTargets(calls: ReadonlyArray<BatchToolCallLike>): Array<{
  participantId: string
  conversationId: string
  count: number
}> {
  const targets = new Map<
    string,
    { participantId: string; conversationId: string; count: number }
  >()
  for (const call of calls) {
    if (call.name !== 'call_client_tool') continue
    const args = call.arguments ?? {}
    const participantId = String(args['participant_id'] ?? '').trim()
    const conversationId = String(args['conversation_id'] ?? '').trim()
    const key = `${participantId}\0${conversationId}`
    const target = targets.get(key)
    if (target) {
      target.count += 1
    } else {
      targets.set(key, { participantId, conversationId, count: 1 })
    }
  }
  return [...targets.values()]
}

export function createClientTool(
  channel: OpenAIChannel,
  nativeToolNames: () => Set<string> = () => new Set(),
): BatchAwareTool {
  return localizeOpenAiCompatTool({
    // A getter, like Python's `@property`: the schema follows the live locale.
    get definition(): Tool['definition'] {
      return {
        name: 'call_client_tool',
        description: trOpenAiCompat('tool_schema.description.call_client_tool'),
        parameters: {
          type: 'object',
          properties: {
            participant_id: {
              type: 'string',
              description: trOpenAiCompat('tool_schema.parameter.call_client_tool.participant_id'),
            },
            conversation_id: {
              type: 'string',
              description: trOpenAiCompat('tool_schema.parameter.call_client_tool.conversation_id'),
            },
            name: {
              type: 'string',
              description: trOpenAiCompat('tool_schema.parameter.call_client_tool.name'),
            },
            arguments: {
              type: 'object',
              description: trOpenAiCompat('tool_schema.parameter.call_client_tool.arguments'),
            },
          },
          required: ['participant_id', 'name'],
        },
      }
    },
    /**
     * Tell each targeted window how many client calls this batch will register,
     * so its HTTP turn is returned once with every call of the batch.
     */
    prepareBatch(calls) {
      for (const target of clientToolBatchTargets(calls)) {
        channel.prepareClientToolBatch(target.participantId, target.conversationId, target.count)
      }
    },
    async execute(args) {
      const name = String(args['name'] ?? '').trim()
      if (!name) throw new Error(trOpenAiCompat('tool_result.client_tool.needs_name'))
      const participantId = String(args['participant_id'] ?? '').trim()
      if (!participantId.startsWith('openai:')) {
        throw new Error(
          trOpenAiCompat('tool_result.client_tool.not_openai', { participant: participantId }),
        )
      }
      let conversationId =
        typeof args['conversation_id'] === 'string' ? args['conversation_id'].trim() : ''
      if (!conversationId) {
        const active = channel.sessions.inFlightFor(participantId)
        if (active.length === 1 && active[0]) {
          conversationId = active[0].conversationId
        } else if (active.length > 1) {
          throw new Error(trOpenAiCompat('tool_result.client_tool.conversation_required'))
        } else {
          throw new Error(trOpenAiCompat('tool_result.client_tool.no_waiter'))
        }
      }
      const turn = channel.sessions.getActive(participantId, conversationId)
      if (!turn || !turn.inFlight) {
        throw new Error(trOpenAiCompat('tool_result.client_tool.no_waiter'))
      }
      const toolArgs =
        args['arguments'] &&
        typeof args['arguments'] === 'object' &&
        !Array.isArray(args['arguments'])
          ? (args['arguments'] as Record<string, unknown>)
          : {}
      let call: ClientToolCall
      try {
        if (nativeToolNames().has(name)) {
          throw new Error(trOpenAiCompat('tool_result.client_tool.native_name', { name }))
        }
        call = turn.registerClientCall(name, toolArgs)
      } catch (err) {
        // This call will not count towards the announced batch; the rest must
        // not wait for it.
        turn.abandonExpectedClientCall()
        throw err
      }
      // Without a prepared batch (the caller is not wired to `prepareBatch`)
      // the call is dispatched immediately, as before.
      if (turn.expectedClientCalls <= 0) turn.flushToolCalls()
      return trOpenAiCompat('tool_result.client_tool.dispatched', { name, call_id: call.id })
    },
  })
}
