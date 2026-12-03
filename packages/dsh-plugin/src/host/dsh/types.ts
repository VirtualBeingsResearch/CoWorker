/**
 * Structural Host contracts used by the Coworker plugin.
 *
 * DSH packages are provided by the running profile. Declaring only the members
 * this plugin reads keeps the package free of a hard runtime dependency on a
 * second copy of Cordis while still matching the verified 0.2.2-rc.5 contracts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export type DshContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image'; attachment: unknown; offloaded?: true }
  | { type: 'file'; attachment: unknown }
  | { type: 'tool-call'; id: string; name: string; arguments: string }
  | { type: string; [key: string]: unknown }

export interface DshMessage {
  readonly id: string
  readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  readonly content: readonly DshContentBlock[]
  readonly source: { readonly kind: string; readonly [key: string]: unknown }
  readonly toolCallId?: string
  readonly isError?: boolean
}

export interface DshSessionHeader {
  readonly id: string
  readonly title?: string
  readonly createdAt?: number
  readonly cwd?: string
  readonly agentPreset?: string
  readonly parentSession?: string
}

export interface DshSession {
  readonly id: string
  readonly header: DshSessionHeader
  append(type: 'user/message', data: DshMessage, options: { surfaceOp: 'append' }): unknown
}

export interface DshAgent {
  readonly id: string
  readonly session?: DshSession
  readonly status?: 'idle' | 'running'
  followup(message: DshMessage): void
  send?(message: DshMessage, target: 'next-turn' | 'next-step', wakeup: boolean): void
  inject?(message: DshMessage): void
  whenIdle?(): Promise<void>
}

export interface DshAgentHandle {
  readonly agent: DshAgent
  dispose(): Promise<void>
}

export interface DshAgents {
  create(options: {
    sessionId: string
    meta?: { cwd?: string; agentPreset?: string; isSeeded?: boolean }
    agentOptions?: { provider?: string; model?: string }
    setup?: (agentCtx: unknown) => void | Promise<void>
    signal?: AbortSignal
  }): Promise<DshAgentHandle>
  resume(options: {
    resumeSessionId: string
    agentOptions?: { provider?: string; model?: string }
    setup?: (agentCtx: unknown) => void | Promise<void>
    signal?: AbortSignal
  }): Promise<DshAgentHandle>
  get(id: string): DshAgent | undefined
  list(): DshAgent[]
}

export interface DshAgentPresetRow {
  readonly id: string
  readonly isDefault?: boolean
  readonly name?: string
  readonly description?: string
  readonly broken?: string
}

export interface DshAgentPresets {
  list(): Promise<readonly DshAgentPresetRow[]>
  resolve(id?: string): Promise<DshAgentPresetRow>
  mount(ctx: unknown, id?: string): Promise<unknown>
}

export interface DshSubagentProvider {
  readonly name: string
  readonly description?: string
}

export interface DshSubagents {
  getProvider(name: string): DshSubagentProvider | undefined
}

export interface DshSessionRecord {
  readonly header: DshSessionHeader
  /** Optional display title persisted alongside a session header. */
  readonly title?: string
  readonly live?: boolean
  readonly persisted?: boolean
}

export interface DshSessionQuery {
  listSessions(): Promise<readonly DshSessionRecord[]>
  readSession?(id: string): Promise<{ header?: DshSessionHeader; events?: readonly unknown[] }>
  /** Optional folded title read (one session). */
  readTitle?(id: string): Promise<{ title?: string } | string | undefined>
  /** Optional batched title observation used by newer DSH releases. */
  readTitleSnapshots?(ids: readonly string[]): Promise<readonly unknown[]>
}

export interface DshSessionController {
  list?(
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<readonly DshSessionRecord[] | { sessions?: readonly DshSessionRecord[] }>
  modelCatalog?(): Promise<unknown>
}

export interface DshCredentialRecord {
  readonly kind: 'api-key' | 'grant'
  readonly key?: string
  readonly payload?: unknown
}

export interface DshCredentials {
  readRecord(key: string): Promise<DshCredentialRecord | undefined>
  modifyRecord(
    key: string,
    mutate: (current: DshCredentialRecord | undefined) => Promise<DshCredentialRecord | undefined>,
  ): Promise<DshCredentialRecord | undefined>
  deleteRecord(key: string): Promise<void>
}

export interface DshConfigEditor {
  edit(
    entry: unknown,
    change: (
      current: Record<string, unknown>,
      inherited: Record<string, unknown>,
    ) => Record<string, unknown>,
  ): Promise<void>
}

export interface DshToolRunContext {
  readonly callId?: string
  readonly name?: string
  readonly agent?: DshAgent
  readonly signal?: AbortSignal
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): DshContentBlock[]
  }
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}

export interface DshTools {
  register(definition: DshToolDefinition): () => void
}

export interface DshLlmProviderInfo {
  readonly id: string
  readonly name: string
}

export interface DshLlmModelInfo {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly description?: string
}

export type DshStreamChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: DshContentBlock }
  | {
      type: 'usage'
      usage: {
        inputTokens?: number
        outputTokens?: number
        totalTokens?: number
        cacheReadTokens?: number
        cacheWriteTokens?: number
      }
    }
  | {
      type: 'finish'
      reason: { kind: string; failure?: { code?: string; message?: string } }
    }

export interface DshLlm {
  listProviders(): readonly DshLlmProviderInfo[]
  listModels(provider: string): Promise<readonly DshLlmModelInfo[]>
  stream(options: {
    provider: string
    model: string
    messages: readonly unknown[]
    system?: string
    tools?: readonly unknown[]
    temperature?: number
    maxTokens?: number
    sessionId?: string
    signal?: AbortSignal
  }): AsyncIterable<DshStreamChunk>
}

export interface DshAttachments {
  admitPromptContent(
    content: readonly unknown[],
  ): Promise<readonly (DshContentBlock | { type: 'image'; attachment: unknown })[]>
}

export interface ApprovalRequest {
  readonly agent?: DshAgent
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface UserQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface UserQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly UserQuestionOption[]
  readonly multiSelect?: boolean
}

export interface UserQuestionRequest {
  readonly agent?: DshAgent
  readonly questions: readonly UserQuestion[]
  readonly signal?: AbortSignal
  readonly wait?: { readonly callId?: string }
}

export interface UserQuestionAnswer {
  answers: Array<{ id: string; selected: string[]; custom?: string }>
}

export interface DshUserQuestions {
  answer(agent: DshAgent, callId: string, answer: UserQuestionAnswer): boolean
}

export interface DshLogger {
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface RpcFailure {
  readonly code: string
  readonly message: string
  readonly details: object
}

export type RpcResult<T = unknown> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: RpcFailure }

export type RpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer?: unknown,
) => Promise<RpcResult>

export interface WebRouteRequest extends IncomingMessage {
  readonly headers: IncomingMessage['headers']
}

export interface DshWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
  }): () => void
}

export interface DshConnection {
  readonly rpc: {
    handle(channel: string, handler: RpcHandler): () => void | Promise<void>
  }
  requestRejection(request: {
    headers: Readonly<Record<string, string | readonly string[] | undefined>>
  }): 401 | 403 | undefined
}

export interface DshStatements {
  readonly file: string
}

export interface DshProfileContext {
  readonly name?: string
  readonly dir?: string
  readonly patchPath?: string
}

export interface DshContext {
  effect(fn: () => void | (() => void), label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: DshContext) => void | (() => void)): () => void
  on(event: 'approval/request', listener: ApprovalWaterfall): () => void
  on(event: 'user-questions/request', listener: UserQuestionWaterfall): () => void
  on(event: string, listener: (...args: never[]) => unknown): () => void
  get<T = unknown>(name: string): T | undefined
  readonly logger?: DshLogger
  readonly webServer?: DshWebServer
  readonly connection?: DshConnection
  readonly tools?: DshTools
  readonly agents?: DshAgents
  readonly agentPresets?: DshAgentPresets
  readonly subagents?: DshSubagents
  readonly sessions?: { list(): DshSession[]; get(id: string): DshSession | undefined }
  readonly sessionQuery?: DshSessionQuery
  readonly sessionController?: DshSessionController
  readonly credentials?: DshCredentials
  readonly configEditor?: DshConfigEditor
  readonly llm?: DshLlm
  readonly attachments?: DshAttachments
  readonly userQuestions?: DshUserQuestions
  readonly profileContext?: DshProfileContext
  readonly fiber?: { readonly entry?: unknown }
}

export type ApprovalWaterfall = (
  request: ApprovalRequest,
  next: () => Promise<ApprovalOutcome>,
) => Promise<ApprovalOutcome>

export type UserQuestionWaterfall = (
  request: UserQuestionRequest,
  next: () => Promise<UserQuestionAnswer>,
) => Promise<UserQuestionAnswer>
