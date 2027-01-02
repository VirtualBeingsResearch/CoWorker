import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { MemoryRecord, PrefixEpochSnapshot, WireMessage } from '@coworker/contracts'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import type { MemoryAccess } from '@coworker/memory'
import { tr } from '@coworker/i18n'
import type { MarkdownAsset, MarkdownAssetLoader } from '../runtime/assets.js'
import { THINKING_EFFORT_LEVELS, normalizeThinkingEffort, type Brain } from '../brain.js'
import {
  BUBBLE_MAX_DEPTH,
  type Bubble,
  type BubbleContextMode,
  type BubbleStore,
  isPlainSchemaObject,
} from '../bubble/bubble.js'
import type { BubbleHandoffMatcher, HandoffCommunicateAdapter } from '../bubble/bubbleHandoff.js'
import { BubbleHandoffMatcher as DefaultHandoffMatcher } from '../bubble/bubbleHandoff.js'
import { readBubbleLog } from '../bubble/bubbleLogIndex.js'
import {
  BUBBLE_IDENTITY_PIN_ID,
  BubbleMiniLoop,
  bubbleShortTermOptionsFrom,
  type BubbleNestedToolsFactory,
  type BubbleShortTermOptions,
} from '../bubble/bubbleLoop.js'
import {
  BUBBLE_WORKSPACE_MODES,
  prepareBubbleWorkspace,
  type BubbleWorkspaceMode,
} from '../bubble/bubbleWorkspace.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { estimateMessageTokens, type ShortTermMemory } from '../context/shortTerm.js'
import {
  MAIN_PARTICIPANT_ID,
  bubbleParticipantId,
  parseBubbleParticipantId,
} from '../sprite/spriteMessaging.js'
import type { SystemPromptBuilder } from '../context/systemPrompt.js'
import type { PrefixSession } from '../context/prefixSession.js'
import type { UsageStatsStore } from '../runtime/usageStats.js'
import { RootResolver } from './builtin.js'
import type { Tool, ToolRegistry, ToolScopeRegistry } from './registry.js'

const BUBBLE_WAIT_DEFAULT_SECONDS = 60
const BUBBLE_WAIT_MAX_SECONDS = 600
const BUBBLE_SPAWN_WAIT_DEFAULT_SECONDS = 60
const BUBBLE_SPAWN_WAIT_MAX_SECONDS = 600
const BUBBLE_WAIT_PREVIEW_CHARS = 300
/** Character budget of one `context_files` entry injected into a bubble. */
export const BUBBLE_CONTEXT_FILE_CHAR_LIMIT = 12_000
/** Default and maximum page size of `bubble_inspect`. */
const BUBBLE_INSPECT_DEFAULT_LIMIT = 20
const BUBBLE_INSPECT_MAX_LIMIT = 100
/** Per-event preview of `bubble_inspect`; comfortably beyond the 500-char check preview. */
export const BUBBLE_INSPECT_PREVIEW_CHARS = 2_000

type BubbleWaitMode = 'all' | 'any'
type BubbleWaitOutcome = 'completed' | 'timeout' | 'aborted'

/** Positive seconds clamped to a sane 1..max range; invalid input uses the default. */
function waitSeconds(value: unknown, fallback: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.max(n, 1), max)
}

function previewText(text: string, max = BUBBLE_WAIT_PREVIEW_CHARS): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}...`
}

function waitSatisfied(bubbles: Bubble[], mode: BubbleWaitMode): boolean {
  return mode === 'any' ? bubbles.some((b) => b.isTerminal()) : bubbles.every((b) => b.isTerminal())
}

/**
 * Event-driven wait for one or more bubbles. It listens to each bubble's
 * `promise` (resolved by its run loop), the caller's abort signal and one
 * timeout timer; it never polls status.
 */
function waitForBubbles(
  bubbles: Bubble[],
  mode: BubbleWaitMode,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BubbleWaitOutcome> {
  if (waitSatisfied(bubbles, mode)) return Promise.resolve('completed')
  if (signal?.aborted) return Promise.resolve('aborted')
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (outcome: BubbleWaitOutcome): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const check = (): void => {
      if (waitSatisfied(bubbles, mode)) finish('completed')
    }
    const onAbort = (): void => finish('aborted')
    for (const bubble of bubbles) {
      const pending = bubble.promise
      if (pending) void pending.then(check, check)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(
      () => finish(waitSatisfied(bubbles, mode) ? 'completed' : 'timeout'),
      Math.max(1, Math.round(timeoutMs)),
    )
    timer.unref?.()
  })
}

/** Localized convergence report shared by `bubble_wait` and spawn waits. */
function describeBubbleWait(
  bubbles: Bubble[],
  mode: BubbleWaitMode,
  outcome: BubbleWaitOutcome,
  elapsedMs: number,
): string {
  const resultLabel =
    outcome === 'completed'
      ? tr('tool_result.bubble.wait_result_completed')
      : outcome === 'timeout'
        ? tr('tool_result.bubble.wait_result_timeout')
        : tr('tool_result.bubble.wait_result_aborted')
  const lines = [
    tr('tool_result.bubble.wait_header', {
      mode,
      result: resultLabel,
      seconds: (elapsedMs / 1000).toFixed(1),
    }),
  ]
  for (const bubble of bubbles) {
    lines.push(
      tr('tool_result.bubble.wait_item', {
        id: bubble.id,
        status: bubble.status,
        used: bubble.cycles_used,
        max: bubble.max_cycles,
        seconds: bubble.elapsedSeconds().toFixed(1),
        input: bubble.token_usage.input_tokens,
        output: bubble.token_usage.output_tokens,
        cached: bubble.token_usage.cached_tokens,
      }),
    )
    if (bubble.result.trim()) {
      lines.push(
        tr('tool_result.bubble.wait_conclusion', {
          result: previewText(bubble.result),
        }),
      )
    }
    if (bubble.error.trim()) {
      lines.push(
        tr('tool_result.bubble.wait_error', {
          error: previewText(bubble.error),
        }),
      )
    }
    if (!bubble.result.trim() && !bubble.error.trim()) {
      lines.push(tr('tool_result.bubble.wait_no_result'))
    }
  }
  if (outcome === 'timeout') {
    const running = bubbles.filter((bubble) => !bubble.isTerminal()).map((bubble) => bubble.id)
    if (running.length > 0) {
      lines.push(tr('tool_result.bubble.wait_still_running', { ids: running.join(', ') }))
    }
  }
  if (outcome === 'aborted') {
    lines.push(tr('tool_result.bubble.wait_aborted_note'))
  }
  return lines.join('\n')
}

/** Short status/conclusion note appended when `bubble_spawn(wait=true)` returns. */
function spawnWaitSuffix(
  bubble: Bubble,
  outcome: BubbleWaitOutcome,
  requestedSeconds: number,
): string {
  if (outcome === 'timeout') {
    return `\n\n${tr('tool_result.bubble.spawn_wait_timeout', {
      id: bubble.id,
      seconds: requestedSeconds,
    })}`
  }
  if (outcome === 'aborted') {
    return `\n\n${tr('tool_result.bubble.spawn_wait_aborted', { id: bubble.id })}`
  }
  let text = `\n\n${tr('tool_result.bubble.spawn_wait_completed', {
    id: bubble.id,
    status: bubble.status,
    used: bubble.cycles_used,
    max: bubble.max_cycles,
    seconds: bubble.elapsedSeconds().toFixed(1),
    result: previewText(bubble.result) || tr('tool_result.bubble.wait_no_result'),
  })}`
  if (bubble.error.trim()) {
    text += tr('tool_result.bubble.spawn_wait_error', {
      error: previewText(bubble.error),
    })
  }
  return text
}

function parseSpawnTimeoutSeconds(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(tr('tool_result.bubble.timeout_seconds_invalid'))
  }
  return n
}

function parseMaxInputTokens(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(tr('tool_result.bubble.max_input_tokens_invalid'))
  }
  return n
}

function parseThinkingEffort(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return null
  const normalized = normalizeThinkingEffort(raw)
  if (!normalized) {
    throw new Error(
      tr('tool_result.bubble.thinking_effort_invalid', {
        value: raw,
        levels: THINKING_EFFORT_LEVELS.join(', '),
      }),
    )
  }
  return normalized
}

/** Validates `workspace`; omitted values keep the pre-isolation default. */
function parseWorkspaceMode(value: unknown): BubbleWorkspaceMode {
  if (value === undefined || value === null || value === '') return 'shared'
  const mode = typeof value === 'string' ? value.trim() : ''
  if ((BUBBLE_WORKSPACE_MODES as readonly string[]).includes(mode)) {
    return mode as BubbleWorkspaceMode
  }
  throw new Error(
    tr('tool_result.bubble.workspace_invalid', {
      value: String(value),
      modes: BUBBLE_WORKSPACE_MODES.join(', '),
    }),
  )
}

interface ResolvedContextMode {
  contextMode: BubbleContextMode
  freshStart: boolean
}

/**
 * Resolves `context_mode` with backward compatibility for `fresh_start`.
 * `fresh_start=true` means `fresh` only when `context_mode` is omitted; an
 * explicit mode that contradicts an explicit boolean is rejected.
 */
function parseContextMode(rawMode: unknown, rawFreshStart: unknown): ResolvedContextMode {
  const explicitFresh = typeof rawFreshStart === 'boolean'
  const legacyFresh = Boolean(rawFreshStart)
  if (rawMode === undefined || rawMode === null) {
    return { contextMode: legacyFresh ? 'fresh' : 'full', freshStart: legacyFresh }
  }
  const mode = typeof rawMode === 'string' ? rawMode.trim() : ''
  if (mode !== 'full' && mode !== 'participant' && mode !== 'fresh') {
    throw new Error(
      tr('tool_result.bubble.context_mode_invalid', {
        value: String(rawMode),
        modes: 'full, participant, fresh',
      }),
    )
  }
  if (explicitFresh && Boolean(rawFreshStart) !== (mode === 'fresh')) {
    throw new Error(
      tr('tool_result.bubble.context_mode_conflict', {
        mode,
        fresh_start: String(Boolean(rawFreshStart)),
      }),
    )
  }
  return { contextMode: mode, freshStart: mode === 'fresh' }
}

function parseOutputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null
  if (!isPlainSchemaObject(raw)) {
    throw new Error(tr('tool_result.bubble.output_schema_invalid'))
  }
  return raw
}

function wireMessageText(message: WireMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((block) => (typeof block['text'] === 'string' ? block['text'] : ''))
    .join('\n')
}

/**
 * Whether a user message was produced for this participant (and optional
 * conversation). The main line embeds the stable IDs in the formatted inbound
 * text, because `WireMessage` itself has no participant field.
 */
function relatedToParticipant(
  message: WireMessage,
  participantId: string,
  conversationId: string,
): boolean {
  if (message.role !== 'user') return false
  const text = wireMessageText(message)
  if (!text.includes(`[${participantId}]`)) {
    // Older or hand-built histories may identify the source by field instead
    // of the formatted inbound text.
    if (message.source !== participantId && message.person_id !== participantId) return false
    return !conversationId || text.includes(`[conversation:${conversationId}]`)
  }
  return !conversationId || text.includes(`[conversation:${conversationId}]`)
}

/**
 * Drops tool results without a matching assistant call and strips tool_calls
 * from an assistant turn whose results are missing, leaving no dangling chain.
 */
function sanitizeParticipantToolChains(messages: WireMessage[]): WireMessage[] {
  const out: WireMessage[] = []
  const pendingToolIds = new Set<string>()
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === 'assistant' && message.tool_calls && message.tool_calls.length > 0) {
      const expected = message.tool_calls
        .map((call) => String(call['id'] ?? ''))
        .filter((id): id is string => Boolean(id))
      const available = new Set<string>()
      for (let next = index + 1; next < messages.length; next += 1) {
        const candidate = messages[next]!
        if (candidate.role === 'user' || candidate.role === 'system') break
        if (candidate.role === 'tool' && candidate.tool_call_id) {
          available.add(candidate.tool_call_id)
        }
      }
      const complete = expected.length > 0 && expected.every((id) => available.has(id))
      if (complete) {
        out.push(message)
        for (const id of expected) pendingToolIds.add(id)
      } else if (wireMessageText(message).trim() || message.reasoning_content) {
        // Keep the assistant's prose, but without a call whose results are absent.
        const { tool_calls: _unpaired, ...rest } = message
        out.push(rest)
      }
      continue
    }
    if (message.role === 'tool') {
      if (message.tool_call_id && pendingToolIds.has(message.tool_call_id)) {
        out.push(message)
        pendingToolIds.delete(message.tool_call_id)
      }
      continue
    }
    out.push(message)
  }
  return out
}

/**
 * Participant-mode context: keep whole turns begun by a matching inbound
 * message, then repair tool chains so the model never sees an orphan result.
 */
function selectParticipantContext(
  messages: readonly WireMessage[],
  participantId: string,
  conversationId: string,
): WireMessage[] {
  const selected: WireMessage[] = []
  let includeTurn = false
  for (const message of messages) {
    if (message.role === 'user') {
      includeTurn = relatedToParticipant(message, participantId, conversationId)
      if (includeTurn) selected.push(message)
      continue
    }
    if (includeTurn) selected.push(message)
  }
  return sanitizeParticipantToolChains(selected)
}

function summarizeContextMode(mode: BubbleContextMode): string {
  return mode === 'fresh' ? 'fresh' : mode === 'participant' ? 'participant' : 'full'
}

interface LoadedContextFile {
  path: string
  content: string
  truncated: boolean
}

/** Reads and bounds `context_files`, reusing the file tools' workspace jail. */
async function loadContextFiles(
  raw: unknown,
  workspaceRoot: string | undefined,
): Promise<LoadedContextFile[]> {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new Error(tr('tool_result.bubble.context_files_invalid'))
  }
  if (raw.length === 0) return []
  const resolver = new RootResolver([workspaceRoot || process.cwd()])
  const loaded: LoadedContextFile[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(tr('tool_result.bubble.context_files_invalid'))
    }
    const requested = item.trim()
    if (seen.has(requested)) continue
    seen.add(requested)
    // RootResolver throws the localized path_outside error for escapes.
    const full = resolver.resolve(requested)
    let text: string
    try {
      text = await fs.readFile(full, 'utf8')
    } catch (err) {
      throw new Error(
        tr('tool_result.bubble.context_file_read_error', {
          path: requested,
          error: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      )
    }
    const truncated = text.length > BUBBLE_CONTEXT_FILE_CHAR_LIMIT
    loaded.push({
      path: requested,
      content: truncated ? text.slice(0, BUBBLE_CONTEXT_FILE_CHAR_LIMIT) : text,
      truncated,
    })
  }
  return loaded
}

function contextFileMessage(file: LoadedContextFile): string {
  const body = tr('tool_result.bubble.context_file', {
    path: file.path,
    content: file.content,
  })
  return file.truncated
    ? `${body}\n\n${tr('tool_result.bubble.context_file_truncated', {
        path: file.path,
        limit: BUBBLE_CONTEXT_FILE_CHAR_LIMIT,
      })}`
    : body
}

function inspectPreview(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= BUBBLE_INSPECT_PREVIEW_CHARS) return trimmed
  return `${trimmed.slice(0, BUBBLE_INSPECT_PREVIEW_CHARS)}...`
}

function inspectToolCallNames(value: unknown): string {
  if (!Array.isArray(value)) return ''
  return value
    .map((call) => {
      if (!call || typeof call !== 'object' || Array.isArray(call)) return ''
      const rec = call as Record<string, unknown>
      const name = typeof rec['name'] === 'string' ? rec['name'] : ''
      const args = rec['arguments']
      const argText = args && typeof args === 'object' ? JSON.stringify(args) : String(args ?? '')
      return `${name}(${argText})`
    })
    .filter(Boolean)
    .join(', ')
}

/** One readable line group for a logged event. */
function describeInspectEvent(entry: Record<string, unknown>): { kind: string; detail: string } {
  if (entry['__meta__']) {
    return {
      kind: tr('tool_result.bubble.inspect_kind_meta'),
      detail: tr('tool_result.bubble.inspect_meta', {
        status: String(entry['status'] ?? ''),
        cycles: String(entry['cycles_used'] ?? 0),
        goal: String(entry['goal'] ?? ''),
      }),
    }
  }
  const type = String(entry['type'] ?? '')
  if (type === 'message_in') {
    return {
      kind: tr('tool_result.bubble.inspect_kind_inbound'),
      detail: tr('tool_result.bubble.inspect_inbound', {
        participant: String(entry['participant_id'] ?? ''),
        source: String(entry['source'] ?? ''),
        content: inspectPreview(String(entry['content'] ?? '')),
      }),
    }
  }
  if (type === 'llm_response') {
    const reasoning = String(entry['reasoning_content'] ?? '').trim()
    const content = String(entry['content'] ?? '').trim()
    const calls = inspectToolCallNames(entry['tool_calls'])
    const parts: string[] = []
    if (reasoning) {
      parts.push(tr('tool_result.bubble.inspect_reasoning', { content: inspectPreview(reasoning) }))
    }
    if (content) {
      parts.push(tr('tool_result.bubble.inspect_content', { content: inspectPreview(content) }))
    }
    if (calls) {
      parts.push(tr('tool_result.bubble.inspect_tool_calls', { calls: inspectPreview(calls) }))
    }
    return {
      kind: tr('tool_result.bubble.inspect_kind_thinking'),
      detail: parts.join('\n') || tr('tool_result.bubble.inspect_no_detail'),
    }
  }
  if (type === 'tool_call') {
    const args = entry['arguments']
    return {
      kind: tr('tool_result.bubble.inspect_kind_thinking'),
      detail: tr('tool_result.bubble.inspect_tool_call', {
        name: String(entry['name'] ?? ''),
        arguments: inspectPreview(args && typeof args === 'object' ? JSON.stringify(args) : ''),
      }),
    }
  }
  if (type === 'tool_result') {
    return {
      kind: tr('tool_result.bubble.inspect_kind_tool_result'),
      detail: tr('tool_result.bubble.inspect_tool_result', {
        name: String(entry['name'] ?? ''),
        error: entry['is_error'] === true ? tr('tool_result.bubble.inspect_tool_error') : '',
        content: inspectPreview(String(entry['content'] ?? '')),
      }),
    }
  }
  if (type === 'memory_compression') {
    return {
      kind: tr('tool_result.bubble.inspect_kind_compression'),
      detail: tr('tool_result.bubble.inspect_compression', {
        trigger: String(entry['trigger'] ?? ''),
        messages: String(entry['messages_compressed'] ?? 0),
        storage: String(entry['storage'] ?? ''),
      }),
    }
  }
  if (type === 'palace_injection') {
    return {
      kind: tr('tool_result.bubble.inspect_kind_meta'),
      detail: tr('tool_result.bubble.inspect_palace', {
        palaces: Array.isArray(entry['palaces'])
          ? entry['palaces'].map((value) => String(value)).join(', ')
          : '',
      }),
    }
  }
  return {
    kind: tr('tool_result.bubble.inspect_kind_meta'),
    detail: tr('tool_result.bubble.inspect_other', {
      type,
      content: inspectPreview(JSON.stringify(entry)),
    }),
  }
}

function memoryFallbackEvents(bubble: Bubble): Array<Record<string, unknown>> {
  return bubble.inner_messages.map((message) => {
    if (message.role === 'assistant') {
      return {
        type: 'llm_response',
        content: wireMessageText(message),
        reasoning_content: message.reasoning_content ?? null,
        tool_calls: message.tool_calls ?? [],
      }
    }
    if (message.role === 'tool') {
      return {
        type: 'tool_result',
        content: wireMessageText(message),
        name: '',
        is_error: false,
      }
    }
    return {
      type: 'message_in',
      participant_id: '',
      source: message.source ?? '',
      content: wireMessageText(message),
    }
  })
}

export interface BubbleToolsOptions {
  store: BubbleStore
  shortTerm: ShortTermMemory
  parentBrain: Brain
  fullRegistry: ToolRegistry
  systemPromptBuilder: SystemPromptBuilder
  inbox: InboxWatcher
  logsDir?: string
  palaces?: MarkdownAssetLoader | null
  skills?: MarkdownAssetLoader | null
  memory?: MemoryAccess | null
  communicateAdapter?: HandoffCommunicateAdapter | null
  resolveParticipantId?: (rawId: string) => string
  /**
   * The sprite (as `sprite:<id>`) that owns a conversation, when the main
   * line handed it over. A bubble cannot be bound to such a conversation.
   */
  findParticipantOwner?: (participantId: string, conversationId: string | null) => string | null
  liveStreamTransport?: (participantId: string) => string | null
  handoffMatcher?: BubbleHandoffMatcher
  /** Live channel metadata, threaded into bubble loops for source labels. */
  channelMeta?: ChannelMetadataQuery
  maintainPlaceholders?: () => Promise<void>
  workspaceRoot?: string
  defaultThinking?: boolean | (() => boolean)
  usageStats?: UsageStatsStore | null
  /** Tool-scope registry a bubble's scope binds through (plugin tool teardown). */
  toolScopes?: ToolScopeRegistry | null
  /** Longest image edge for the `visual_analyze` a bubble rebuilds on its brain. */
  imageMaxDimension?: number
  /** Hard timeout of the bubbles' code jobs, the main thread's `AGENT__CODE_HARD_TIMEOUT`. */
  codeHardTimeoutMs?: number
  /**
   * Internal address the bubbles report to through `communicate`: `main` for
   * the main line, `sprite:<id>` for a sprite. Defaults to `main`.
   */
  ownerAddress?: string
  /**
   * Short-term memory budget a bubble inherits. Defaults to the effective
   * budget of `shortTerm`, so a bubble compresses like the main line.
   */
  shortTermOptions?: BubbleShortTermOptions
  /** Inline character budget for one bubble tool result; `<= 0` disables folding. */
  toolResultFoldChars?: number
  /**
   * Set when these tools are rebuilt inside a bubble. The spawn, wait, and
   * cancel tools are then bound to that parent: children fork its short-term
   * memory and workspace, and only its descendants may be waited on or
   * cancelled.
   */
  /**
   * Owning scope's `PrefixSession` (or lazy getter for nested parent bubbles)
   * used to synchronously CoW-fork the parent epoch at `bubble_spawn` time.
   */
  prefixSession?: PrefixSession | null | (() => PrefixSession | null)
  /** Optional bounded barrier awaiting in-flight plugin host mutations before each bubble turn. */
  waitForPluginSettled?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
  scope?: BubbleToolsScope
}

/** The parent bubble a scoped set of bubble tools belongs to. */
export interface BubbleToolsScope {
  parentBubble: Bubble
}

function resolveBubbleModelConfig(
  parentBrain: Brain,
  provider: string,
  model: string,
): { provider: string; model: string } {
  const resolvedProvider = provider.trim() || parentBrain.currentProvider
  if (model.trim()) return { provider: resolvedProvider, model: model.trim() }
  if (resolvedProvider === parentBrain.currentProvider) {
    return { provider: resolvedProvider, model: parentBrain.currentModel }
  }
  const provObj = parentBrain.getProvider(resolvedProvider)
  return {
    provider: resolvedProvider,
    model: provObj?.defaultModel ?? '',
  }
}

export function startBubbleMiniLoop(
  bubble: Bubble,
  options: {
    parentBrain: Brain
    fullRegistry: ToolRegistry
    systemPromptBuilder: SystemPromptBuilder
    store: BubbleStore
    inbox: InboxWatcher
    logsDir?: string
    memory?: MemoryAccess | null
    communicateAdapter?: HandoffCommunicateAdapter | null
    maintainPlaceholders?: () => Promise<void>
    workspaceRoot?: string
    usageStats?: UsageStatsStore | null
    /** Live channel metadata, threaded into bubble loops for source labels. */
    channelMeta?: ChannelMetadataQuery
    toolScopes?: ToolScopeRegistry | null
    imageMaxDimension?: number
    codeHardTimeoutMs?: number
    shortTermOptions?: BubbleShortTermOptions
    toolResultFoldChars?: number
    /** Scoped bubble tools a nested child receives from its parent. */
    nestedTools?: BubbleNestedToolsFactory | null
    /** Internal address the bubbles report to; defaults to `main`. */
    ownerAddress?: string
    /** Prompt builder forwarded only when the owning scope uses a PrefixSession. */
    usePromptBuilderForPrefix?: boolean
    initialPrefixEpoch?: PrefixEpochSnapshot | null
    waitForPluginSettled?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
  },
): void {
  if (!bubble.brain) {
    throw new Error(tr('tool_result.bubble.brain_missing', { id: bubble.id }))
  }
  const miniLoop = new BubbleMiniLoop({
    bubble,
    brain: bubble.brain,
    toolRegistry: options.fullRegistry,
    systemPrompt: options.initialPrefixEpoch?.system_prompt ?? options.systemPromptBuilder.build(),
    promptBuilder: options.usePromptBuilderForPrefix ? options.systemPromptBuilder : null,
    initialPrefixEpoch: options.initialPrefixEpoch ?? null,
    bubbleStore: options.store,
    inboxWatcher: options.inbox,
    logsDir: options.logsDir,
    memory: options.memory,
    communicateAdapter: options.communicateAdapter,
    maintainPlaceholders: options.maintainPlaceholders,
    workspaceRoot: options.workspaceRoot,
    usageStats: options.usageStats,
    channelMeta: options.channelMeta,
    toolScopes: options.toolScopes,
    imageMaxDimension: options.imageMaxDimension,
    codeHardTimeoutMs: options.codeHardTimeoutMs,
    shortTermOptions: options.shortTermOptions,
    toolResultFoldChars: options.toolResultFoldChars,
    nestedTools: options.nestedTools,
    ownerAddress: options.ownerAddress,
    waitForPluginSettled: options.waitForPluginSettled,
  })
  bubble.promise = miniLoop.run()
}

/**
 * Rebuilds the orchestration tools a bubble uses for its own children. The
 * spawn, wait, cancel, and control tools keep the main line's definitions byte
 * for byte (so a forked bubble still reuses the prompt prefix cache) but are
 * bound to the parent bubble's live short-term memory, brain, prefix session,
 * and workspace.
 */
export function createScopedBubbleTools(
  options: BubbleToolsOptions,
  parentBubble: Bubble,
  parentShortTerm: ShortTermMemory,
  getParentPrefixSession?: () => PrefixSession | null,
): Tool[] {
  const scopedNames = new Set(['bubble_spawn', 'bubble_wait', 'bubble_cancel', 'bubble_control'])
  return createBubbleTools({
    ...options,
    shortTerm: parentShortTerm,
    parentBrain: parentBubble.brain ?? options.parentBrain,
    workspaceRoot: options.workspaceRoot,
    ...(getParentPrefixSession ? { prefixSession: getParentPrefixSession } : {}),
    scope: { parentBubble },
  }).filter(
    (tool) =>
      scopedNames.has(tool.definition.name) &&
      options.fullRegistry.get(tool.definition.name) !== undefined,
  )
}

/**
 * Python-aligned Bubble orchestration tools: `bubble_spawn`, `bubble_check`
 * (which lists the active bubbles when called without an id), `bubble_cancel`,
 * `bubble_control`, `bubble_done`, plus the
 * `bubble_wait` convergence primitive main-line `bubble_wait_input` tool.
 */
export function createBubbleTools(options: BubbleToolsOptions): Tool[] {
  const {
    store,
    shortTerm,
    parentBrain,
    fullRegistry,
    systemPromptBuilder,
    inbox,
    logsDir,
    palaces,
    skills,
    memory,
    communicateAdapter,
    resolveParticipantId,
    findParticipantOwner,
    liveStreamTransport,
    maintainPlaceholders,
    workspaceRoot,
    usageStats,
    toolScopes,
    imageMaxDimension,
    codeHardTimeoutMs,
    shortTermOptions,
    toolResultFoldChars,
    ownerAddress,
    prefixSession: prefixSessionOption,
    waitForPluginSettled,
  } = options
  const resolveParentPrefixSession = (): PrefixSession | null =>
    typeof prefixSessionOption === 'function'
      ? prefixSessionOption()
      : (prefixSessionOption ?? null)
  const hasPrefixSessionAuthority =
    prefixSessionOption !== undefined && prefixSessionOption !== null
  const bubbleShortTermOptions = shortTermOptions ?? bubbleShortTermOptionsFrom(shortTerm)
  const handoffMatcher = options.handoffMatcher ?? new DefaultHandoffMatcher()
  const parentBubble = options.scope?.parentBubble ?? null
  // A nested bubble shares its parent's effective workspace unless it asks for
  // its own isolation. The toolkit's `workspaceRoot` stays the main root so a
  // started child still knows which file tools it inherited.
  const spawnWorkspaceRoot =
    parentBubble?.workspace_path && existsSync(parentBubble.workspace_path)
      ? parentBubble.workspace_path
      : workspaceRoot
  const nestedToolsFactory: BubbleNestedToolsFactory = (
    childBubble,
    childShortTerm,
    getChildPrefixSession,
  ) => {
    if (childBubble.mode || childBubble.depth >= BUBBLE_MAX_DEPTH) return []
    return createScopedBubbleTools(options, childBubble, childShortTerm, getChildPrefixSession)
  }

  const shouldUseHandoffTransparency = (participantId: string): boolean => {
    const transport = liveStreamTransport ? liveStreamTransport(participantId) : null
    return handoffMatcher.matches(participantId, { streamTransport: transport })
  }

  const injectPalaces = async (
    bubble: Bubble,
    resolvedPalaces: MarkdownAsset[],
    goal: string,
  ): Promise<void> => {
    const allTags: string[] = []
    const critLoaded: string[] = []
    const relatedAll: string[] = []
    for (const palace of resolvedPalaces) {
      for (const tag of palace.memoryTags) {
        if (!allTags.includes(tag)) allTags.push(tag)
      }
      for (const rs of palace.relatedSkills) {
        if (!relatedAll.includes(rs)) relatedAll.push(rs)
      }
      if (skills) {
        for (const sname of palace.criticalSkills) {
          const skill = skills.get(sname) ?? skills.loadAll().find((s) => s.name === sname)
          if (!skill) continue
          critLoaded.push(sname)
          bubble.forked_context.push({
            role: 'system',
            content: tr('tool_result.bubble.palace_skill', {
              palace: palace.name,
              skill: sname,
              body: skill.body,
            }),
          })
        }
      }
      bubble.forked_context.push({
        role: 'system',
        content: tr('tool_result.bubble.palace', {
          palace: palace.name,
          body: palace.body,
        }),
      })
    }
    bubble.palace_tags = allTags

    let recalled: MemoryRecord[] = []
    if (allTags.length > 0 && memory) {
      try {
        recalled = memory.supportsSearch
          ? await memory.search({ query: goal, tags: allTags, top_k: 8 })
          : await memory.list(undefined, 8, { tags: allTags })
      } catch {
        recalled = []
      }
      if (recalled.length > 0) {
        const lines = [tr('tool_result.bubble.palace_memory', { tags: allTags.join(', ') })]
        recalled.forEach((m, idx) => {
          lines.push(
            tr('tool_result.bubble.memory_item', {
              index: idx + 1,
              id: m.id,
              category: m.category,
              content: m.content,
            }),
          )
        })
        bubble.forked_context.push({
          role: 'system',
          content: lines.join('\n'),
          recalled_memory_ids: recalled.map((m) => m.id),
        })
      }
    }

    bubble.palace_injection = {
      palaces: resolvedPalaces.map((p) => p.name),
      tags: allTags,
      critical_skills: critLoaded,
      related_skills: relatedAll,
      recalled: recalled.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        metadata: m.metadata,
      })),
    }
  }

  const bubbleSpawnTool: Tool = {
    definition: {
      name: 'bubble_spawn',
      description:
        '创建一个独立的「思考泡泡」并发执行子任务，有独立的 LLM 实例，可并行运行。若传入 bubble_id 则续跑已完成、超时、出错或重启中断的泡泡，并恢复其完整上下文；可选 context_mode 控制上下文装配（full 继承主线、participant 仅保留目标对象相关切片、fresh 仅保留 pinned），也可用 context_files 注入工作区文件。支持挂载 palaces（记忆宫殿）与绑定 participant_id/conversation_id；可设置 wall-clock 超时、思考档位、累计输入 token 预算与最终结果的 output_schema，并可用 wait=true 同步等待本次结果。',
      parameters: {
        type: 'object',
        properties: {
          goal: {
            type: 'string',
            description:
              '新建泡泡的具体目标；未传 bubble_id 时必填。传入 bubble_id 续跑时作为可选续跑指令。',
          },
          bubble_id: {
            type: 'string',
            description: '要续跑的泡泡 ID（已完成、超时、出错或重启中断）；传入后不新建泡泡。',
          },
          max_cycles: {
            type: 'integer',
            description: '新建时的最大执行轮次；续跑时的额外轮次（1-50），默认 10。',
            default: 10,
          },
          fresh_start: {
            type: 'boolean',
            description:
              '兼容参数：全新开始，不继承当前对话历史，仅保留 pinned context，默认 false；等价于 context_mode=fresh。',
            default: false,
          },
          context_mode: {
            type: 'string',
            enum: ['full', 'participant', 'fresh'],
            description:
              '上下文装配方式：full 继承主线完整上下文（默认，优先复用前缀缓存）；participant 仅保留该对象相关切片；fresh 仅保留 pinned 并隐藏被拦截工具。未传时由 fresh_start 推导。',
          },
          context_files: {
            type: 'array',
            items: { type: 'string' },
            description:
              '要注入泡泡上下文的文件路径列表（必须位于工作区内）；超长文件会截断并提示用 read_file 完整阅读。',
          },
          output_schema: {
            type: 'object',
            description:
              '可选 JSON Schema 对象；声明后最终 bubble_done(result=...) 的 result 必须解析为满足该 Schema 的 JSON，首次不通过会返回校验明细并允许修正一次。',
          },
          palaces: {
            type: 'array',
            items: { type: 'string' },
            description: '挂载的记忆宫殿名称列表（见 [PALACES]）。',
          },
          participant_id: {
            type: 'string',
            description: '该任务服务的对象 id（后续该对象的消息会在无歧义时直接转交给此泡泡）。',
          },
          conversation_id: {
            type: 'string',
            description: '可选的会话 ID。与 participant_id 一同绑定。',
          },
          thinking: {
            type: 'boolean',
            description: '是否启用扩展思考模式，默认 true。',
            default: true,
          },
          provider: {
            type: 'string',
            description: '泡泡创建时使用的模型 provider；留空继承主线程。',
          },
          model: {
            type: 'string',
            description: '泡泡创建时使用的模型；留空继承主线程。',
          },
          timeout_seconds: {
            type: 'number',
            description:
              '本次运行的 wall-clock 硬超时秒数；正数有效。到期会中断在途调用并以 timeout 收尾和摘要。',
          },
          thinking_effort: {
            type: 'string',
            enum: [...THINKING_EFFORT_LEVELS],
            description:
              '思考档位（none/auto/minimal/low/medium/high/xhigh/max）；未传时沿用 thinking 的原有行为，续跑时从快照恢复。',
          },
          max_input_tokens: {
            type: 'integer',
            description:
              '泡泡生命周期内累计 input_tokens 的软上限；正整数有效。触达后停止新循环并以 timeout 收尾和摘要。',
          },
          wait: {
            type: 'boolean',
            description:
              '是否同步等待本次新建或续跑的泡泡结束（默认 false）；超时仍在运行时返回运行中提示，泡泡之后仍会异步合并。',
            default: false,
          },
          wait_timeout_seconds: {
            type: 'number',
            description: 'wait=true 时的最长等待秒数，默认 60，上限 600。',
          },
          workspace: {
            type: 'string',
            enum: [...BUBBLE_WORKSPACE_MODES],
            description:
              '工作区隔离方式：shared（默认，沿用父级工作区）；worktree（在 Git 仓库中创建独立分支与工作树，收尾附 diff 供审阅合并）；tempdir（独立临时目录）。',
            default: 'shared',
          },
        },
        required: [],
      },
    },
    async execute(args, ctx) {
      const bubbleId = typeof args['bubble_id'] === 'string' ? args['bubble_id'].trim() : ''
      const goal = typeof args['goal'] === 'string' ? args['goal'] : ''
      const rawMaxCycles = args['max_cycles']
      const spawnTimeoutSeconds = parseSpawnTimeoutSeconds(args['timeout_seconds'])
      const spawnMaxInputTokens = parseMaxInputTokens(args['max_input_tokens'])
      const spawnThinkingEffort = parseThinkingEffort(args['thinking_effort'])
      const waitForResult = args['wait'] === true
      const waitTimeoutSeconds = waitSeconds(
        args['wait_timeout_seconds'],
        BUBBLE_SPAWN_WAIT_DEFAULT_SECONDS,
        BUBBLE_SPAWN_WAIT_MAX_SECONDS,
      )
      // Validate the mode on every call, including a resume that ignores it, so
      // a typo cannot be silently accepted.
      const { contextMode, freshStart } = parseContextMode(
        args['context_mode'],
        args['fresh_start'],
      )
      const workspaceMode = parseWorkspaceMode(args['workspace'])
      if (parentBubble && parentBubble.depth >= BUBBLE_MAX_DEPTH) {
        throw new Error(tr('tool_result.bubble.nested_depth_limit', { max: BUBBLE_MAX_DEPTH }))
      }

      if (bubbleId) {
        if (parentBubble && !store.isDescendantOf(bubbleId, parentBubble.id)) {
          throw new Error(tr('tool_result.bubble.not_descendant', { id: bubbleId }))
        }
        const parsedCycles = rawMaxCycles === undefined ? 10 : Number(rawMaxCycles)
        if (!Number.isInteger(parsedCycles)) {
          throw new Error(tr('tool_result.bubble.max_cycles_integer'))
        }
        const requestedCycles = Math.max(1, Math.min(parsedCycles, BubbleMiniLoop.CYCLES_HARD_CAP))
        const prev = store.get(bubbleId)
        const prevMax = prev?.max_cycles ?? 0
        const resumed = store.resume(bubbleId, {
          additionalCycles: requestedCycles,
          maxCyclesCap: BubbleMiniLoop.CYCLES_HARD_CAP,
        })
        if (typeof resumed === 'string') {
          throw new Error(resumed)
        }
        // A resumed run starts from the persisted budgets unless this call
        // overrides them, and the snapshot records the effective values.
        if (spawnTimeoutSeconds !== null) resumed.timeout_seconds = spawnTimeoutSeconds
        if (spawnMaxInputTokens !== null) resumed.max_input_tokens = spawnMaxInputTokens
        if (spawnThinkingEffort !== null) {
          resumed.thinking_effort = spawnThinkingEffort
          resumed.thinking = spawnThinkingEffort !== 'none'
        }
        try {
          // A bubble restored from disk has no live Brain. Rebuild it from the
          // configured model; if that provider is gone, fall back to the
          // parent's active provider/model instead of failing the resume.
          if (!resumed.brain) {
            let provider = resumed.provider
            let model = resumed.model
            if (!parentBrain.getProvider(provider)) {
              provider = parentBrain.currentProvider
              model = parentBrain.currentModel
              resumed.provider = provider
              resumed.model = model
            }
            if (!parentBrain.getProvider(provider)) {
              throw new Error(tr('tool_result.bubble.unknown_provider', { provider }))
            }
            resumed.brain = parentBrain.cloneForBubble({
              provider,
              model,
              thinking: resumed.thinking,
              thinkingEffort: resumed.thinking_effort,
            })
          } else if (spawnThinkingEffort !== null) {
            resumed.brain.updateModelConfig({ thinking_effort: resumed.thinking_effort })
          }
          store.saveSnapshot(resumed)
          if (goal.trim()) {
            resumed.enqueueInbox({
              kind: 'bubble_message',
              sender_id: MAIN_PARTICIPANT_ID,
              message: goal.trim(),
              owner: true,
            })
          }
          resumed.handoff_transparency =
            resumed.handoff_transparency || shouldUseHandoffTransparency(resumed.participant_id)
          startBubbleMiniLoop(resumed, {
            parentBrain,
            fullRegistry,
            systemPromptBuilder,
            store,
            inbox,
            logsDir,
            memory,
            communicateAdapter,
            maintainPlaceholders,
            workspaceRoot,
            usageStats,
            toolScopes,
            imageMaxDimension,
            codeHardTimeoutMs,
            shortTermOptions: bubbleShortTermOptions,
            toolResultFoldChars,
            nestedTools: nestedToolsFactory,
            ownerAddress,
            usePromptBuilderForPrefix: hasPrefixSessionAuthority,
            initialPrefixEpoch: null,
            waitForPluginSettled,
          })
        } catch (err) {
          resumed.status = 'error'
          resumed.error = tr('tool_result.bubble.resume_failed', {
            error: err instanceof Error ? err.message : String(err),
          })
          store.markDone(resumed)
          throw new Error(resumed.error, { cause: err })
        }
        const added = resumed.max_cycles - prevMax
        const instruction = goal.trim() ? tr('tool_result.bubble.resume_instruction') : ''
        const resumedMessage = tr('tool_result.bubble.resumed', {
          id: resumed.id,
          count: resumed.resume_count,
          before: prevMax,
          after: resumed.max_cycles,
          added,
          instruction,
        })
        if (!waitForResult) return resumedMessage
        const outcome = await waitForBubbles(
          [resumed],
          'all',
          waitTimeoutSeconds * 1000,
          ctx.signal,
        )
        return resumedMessage + spawnWaitSuffix(resumed, outcome, waitTimeoutSeconds)
      }

      if (!goal.trim()) {
        throw new Error(tr('tool_result.bubble.needs_goal'))
      }

      let resolvedParticipantId =
        typeof args['participant_id'] === 'string' ? args['participant_id'].trim() : ''
      if (resolvedParticipantId && resolveParticipantId) {
        resolvedParticipantId = resolveParticipantId(resolvedParticipantId)
      }
      const conversationId =
        typeof args['conversation_id'] === 'string' ? args['conversation_id'].trim() : ''
      if (contextMode === 'participant' && !resolvedParticipantId) {
        throw new Error(tr('tool_result.bubble.participant_context_requires_id'))
      }
      // A conversation handed to a sprite belongs to it; a bubble on it
      // would never see a message.
      if (resolvedParticipantId) {
        const owner = findParticipantOwner?.(resolvedParticipantId, conversationId || null)
        if (owner) {
          throw new Error(
            tr('tool_result.bubble.participant_owned_by_sprite', {
              participant: resolvedParticipantId,
              sprite: owner,
            }),
          )
        }
      }
      const outputSchema = parseOutputSchema(args['output_schema'])
      const contextFiles = await loadContextFiles(args['context_files'], spawnWorkspaceRoot)
      const defaultThinking =
        typeof options.defaultThinking === 'function'
          ? options.defaultThinking()
          : (options.defaultThinking ?? true)
      const thinking =
        spawnThinkingEffort !== null
          ? spawnThinkingEffort !== 'none'
          : typeof args['thinking'] === 'boolean'
            ? args['thinking']
            : defaultThinking
      const maxCycles = Math.max(
        1,
        Math.min(
          typeof rawMaxCycles === 'number' && Number.isFinite(rawMaxCycles)
            ? Math.trunc(rawMaxCycles)
            : 10,
          BubbleMiniLoop.CYCLES_HARD_CAP,
        ),
      )

      const resolved = resolveBubbleModelConfig(
        parentBrain,
        typeof args['provider'] === 'string' ? args['provider'] : '',
        typeof args['model'] === 'string' ? args['model'] : '',
      )
      if (!parentBrain.getProvider(resolved.provider)) {
        throw new Error(tr('tool_result.bubble.unknown_provider', { provider: resolved.provider }))
      }
      if (!resolved.model) {
        throw new Error(tr('tool_result.bubble.provider_no_model', { provider: resolved.provider }))
      }

      const rawPalaces = Array.isArray(args['palaces'])
        ? args['palaces'].map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      const resolvedPalaces: MarkdownAsset[] = []
      if (rawPalaces.length > 0) {
        if (!palaces) {
          throw new Error(tr('tool_result.bubble.palaces_disabled'))
        }
        palaces.loadAll()
        for (const pname of rawPalaces) {
          const palace = palaces.get(pname)
          if (!palace) {
            const available =
              palaces
                .list()
                .map((p) => p.name)
                .join(', ') || tr('tool_result.bubble.none')
            throw new Error(tr('tool_result.bubble.palace_missing', { name: pname, available }))
          }
          resolvedPalaces.push(palace)
        }
      }

      // The parent's own identity pin must not travel into a child: the child
      // installs its own identity under the same pin id, and a stale copy
      // would be reinjected after compression.
      const pinnedContext =
        contextMode === 'full'
          ? []
          : shortTerm
              .pinnedAsMessages()
              .filter((message) => message.pin_id !== BUBBLE_IDENTITY_PIN_ID)
      const pinnedIds = new Set(
        pinnedContext.map((message) => message.pin_id).filter((id): id is string => Boolean(id)),
      )
      const participantContext =
        contextMode === 'participant'
          ? selectParticipantContext(shortTerm.all(), resolvedParticipantId, conversationId).filter(
              (message) => !message.pin_id || !pinnedIds.has(message.pin_id),
            )
          : []
      const forkedContext: WireMessage[] =
        contextMode === 'full'
          ? [...shortTerm.all()]
          : contextMode === 'fresh'
            ? pinnedContext
            : [...pinnedContext, ...participantContext]
      const sameModelAsParent =
        resolved.provider === parentBrain.currentProvider &&
        resolved.model === parentBrain.currentModel
      // Synchronously CoW-capture the parent's active PrefixEpoch at the exact
      // instant `forkedContext` is cloned so async `await`s (palaces/workspace/
      // waitForPluginSettled) can never race against a later parent rotation.
      const inheritedPrefixEpoch =
        contextMode === 'full' && !freshStart && sameModelAsParent
          ? (resolveParentPrefixSession()?.captureInheritedEpoch({
              modelHasVision: parentBrain.canUseVision(resolved.provider, resolved.model),
            }) ?? null)
          : null

      const created = store.create({
        goal,
        forkedContext,
        contextMode,
        contextFiles: contextFiles.map((file) => file.path),
        outputSchema,
        maxCycles,
        provider: resolved.provider,
        model: resolved.model,
        thinking,
        thinkingEffort: spawnThinkingEffort,
        timeoutSeconds: spawnTimeoutSeconds,
        maxInputTokens: spawnMaxInputTokens,
        parent: parentBubble,
        workspaceMode,
      })
      if (typeof created === 'string') {
        throw new Error(created)
      }
      const bubble = created
      try {
        const workspace = prepareBubbleWorkspace({
          bubbleId: bubble.id,
          mode: workspaceMode,
          workspaceRoot: spawnWorkspaceRoot,
          logsDir,
        })
        bubble.workspace_mode = workspace.mode
        bubble.workspace_path = workspace.path
        bubble.workspace_branch = workspace.branch
        bubble.workspace_base = workspace.base
        bubble.workspace_repo = workspace.repo
        // Persist the workspace identity before the first cycle, so a crash
        // still leaves a snapshot a later cleanup sweep can act on.
        store.saveSnapshot(bubble)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        bubble.status = 'error'
        bubble.error = message
        store.markDone(bubble)
        throw new Error(message, { cause: err })
      }
      bubble.forked_tree = [...shortTerm.listTreeNodes()]
      bubble.pinned_items = shortTerm
        .listPinned()
        .filter((item) => item.pin_id !== BUBBLE_IDENTITY_PIN_ID)
        .map((item) => ({ ...item }))
      bubble.fresh_start = freshStart
      bubble.context_mode = contextMode
      bubble.context_files = contextFiles.map((file) => file.path)
      bubble.output_schema = outputSchema
      bubble.participant_id = resolvedParticipantId
      bubble.conversation_id = conversationId
      bubble.handoff_transparency = shouldUseHandoffTransparency(bubble.participant_id)
      bubble.palaces = resolvedPalaces.map((p) => p.name)

      if (contextMode === 'full') {
        const primary = shortTerm.all()
        const last = primary.at(-1)
        if (last?.role === 'assistant' && last.tool_calls && last.tool_calls.length > 0) {
          for (const tc of last.tool_calls) {
            const fn = (tc['function'] as Record<string, unknown> | undefined) ?? {}
            const tcName = String(fn['name'] ?? '')
            const tcArgs = String(fn['arguments'] ?? '')
            const tcId = String(tc['id'] ?? '')
            const content =
              tcName === 'bubble_spawn' && tcArgs.includes(goal)
                ? tr('tool_result.bubble.forked', { id: bubble.id })
                : tr('tool_result.bubble.tool_after_fork', { name: tcName })
            bubble.forked_context.push({
              role: 'tool',
              content,
              tool_call_id: tcId,
            })
          }
        }
      }

      if (resolvedPalaces.length > 0) {
        await injectPalaces(bubble, resolvedPalaces, goal)
      }
      // Appended after the forked prefix/palace blocks: a `full` bubble's
      // leading messages stay byte-identical for prefix-cache reuse.
      for (const file of contextFiles) {
        bubble.forked_context.push({ role: 'system', content: contextFileMessage(file) })
      }

      bubble.brain = parentBrain.cloneForBubble({
        provider: bubble.provider,
        model: bubble.model,
        thinking,
        thinkingEffort: spawnThinkingEffort,
      })
      // Capture the participant/palace/brain configuration at creation time so
      // a crash before the first cycle still resumes with the same context.
      store.saveSnapshot(bubble)
      const forkedTokens = bubble.forked_context.reduce(
        (sum, m) => sum + estimateMessageTokens(m),
        0,
      )
      startBubbleMiniLoop(bubble, {
        parentBrain,
        fullRegistry,
        systemPromptBuilder,
        store,
        inbox,
        logsDir,
        memory,
        communicateAdapter,
        maintainPlaceholders,
        workspaceRoot,
        usageStats,
        toolScopes,
        imageMaxDimension,
        codeHardTimeoutMs,
        shortTermOptions: bubbleShortTermOptions,
        toolResultFoldChars,
        nestedTools: nestedToolsFactory,
        ownerAddress,
        usePromptBuilderForPrefix: hasPrefixSessionAuthority,
        initialPrefixEpoch: inheritedPrefixEpoch,
        waitForPluginSettled,
      })

      const contextDesc =
        contextMode === 'fresh'
          ? tr('tool_result.bubble.fresh_context', { count: bubble.forked_context.length })
          : contextMode === 'participant'
            ? tr('tool_result.bubble.participant_context', {
                count: bubble.forked_context.length,
                participant: bubble.participant_id,
                conversation: bubble.conversation_id
                  ? tr('tool_result.bubble.conversation', { conversation: bubble.conversation_id })
                  : '',
              })
            : tr('tool_result.bubble.forked_context', {
                count: bubble.forked_context.length,
                tokens: forkedTokens,
              })
      const palaceDesc =
        resolvedPalaces.length > 0
          ? tr('tool_result.bubble.mounted_palaces', {
              names: resolvedPalaces.map((p) => p.name).join(', '),
            })
          : ''
      const thinkingDesc = thinking ? '' : tr('tool_result.bubble.fast_mode')
      const modelDesc = tr('tool_result.bubble.model', {
        provider: bubble.provider,
        model: bubble.model,
      })
      let communicationDesc = ''
      if (bubble.participant_id) {
        const conversation = bubble.conversation_id
          ? tr('tool_result.bubble.conversation', { conversation: bubble.conversation_id })
          : ''
        communicationDesc = tr('tool_result.bubble.binding', {
          participant: bubble.participant_id,
          conversation,
        })
        if (bubble.handoff_transparency) {
          communicationDesc += tr('tool_result.bubble.transparent')
        }
      }

      const workspaceDesc =
        bubble.workspace_mode === 'shared'
          ? ''
          : tr('tool_result.bubble.created_workspace', {
              mode: bubble.workspace_mode,
              path: bubble.workspace_path,
              branch: bubble.workspace_branch
                ? tr('tool_result.bubble.created_workspace_branch', {
                    branch: bubble.workspace_branch,
                  })
                : '',
            })
      const createdMessage =
        tr('tool_result.bubble.created', {
          id: bubble.id,
          goal,
          cycles: maxCycles,
          context: contextDesc,
          palaces: palaceDesc,
          thinking: thinkingDesc,
          model: modelDesc,
          communication: communicationDesc,
        }) + workspaceDesc
      if (!waitForResult) return createdMessage
      const outcome = await waitForBubbles([bubble], 'all', waitTimeoutSeconds * 1000, ctx.signal)
      return createdMessage + spawnWaitSuffix(bubble, outcome, waitTimeoutSeconds)
    },
  }

  /** Lists the active bubbles with the address each one is reached at. */
  const listActiveBubbles = (): string => {
    const active = store.listActive()
    if (active.length === 0) return tr('tool_result.bubble.none_active')
    const lines = [tr('tool_result.bubble.list_title', { count: active.length })]
    for (const b of active) {
      const tags: string[] = []
      if (b.participant_id) {
        tags.push(tr('tool_result.bubble.list_participant', { participant: b.participant_id }))
      }
      if (b.conversation_id) {
        tags.push(tr('tool_result.bubble.list_conversation', { conversation: b.conversation_id }))
      }
      if (b.handoff_transparency) {
        tags.push(tr('tool_result.bubble.list_transparency'))
      }
      if (b.palaces.length > 0) {
        tags.push(tr('tool_result.bubble.list_palaces', { palaces: b.palaces.join(',') }))
      }
      if (b.provider || b.model) {
        tags.push(tr('tool_result.bubble.list_model', { provider: b.provider, model: b.model }))
      }
      if (b.resume_count > 0) {
        tags.push(tr('tool_result.bubble.list_resumes', { count: b.resume_count }))
      }
      tags.push(
        tr('tool_result.bubble.list_tree', {
          depth: b.depth,
          parent: b.parent_id
            ? bubbleParticipantId(b.parent_id)
            : tr('tool_result.bubble.tree_main'),
          root: b.root_id,
        }),
      )
      tags.push(tr('tool_result.bubble.list_workspace', { mode: b.workspace_mode }))
      if (b.workspace_branch) {
        tags.push(tr('tool_result.bubble.list_workspace_branch', { branch: b.workspace_branch }))
      }
      const tagStr = tags.length > 0 ? ` | ${tags.join(' ')}` : ''
      lines.push(
        tr('tool_result.bubble.list_item', {
          id: bubbleParticipantId(b.id),
          status: b.status,
          used: b.cycles_used,
          max: b.max_cycles,
          seconds: b.elapsedSeconds().toFixed(0),
          tags: tagStr,
          goal: b.goal.slice(0, 60),
        }),
      )
    }
    return lines.join('\n')
  }

  const bubbleCheckTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'bubble_check',
      description: '查看指定泡泡的状态和结论；省略 bubble_id 时列出所有活跃泡泡及其通信地址。',
      parameters: {
        type: 'object',
        properties: {
          bubble_id: {
            type: 'string',
            description: '泡泡 ID 或 bubble:<id> 地址；省略时列出所有活跃泡泡。',
          },
        },
        required: [],
      },
    },
    async execute(args) {
      const requested = String(args['bubble_id'] ?? '').trim()
      // Without an id the call lists the active bubbles, the former `bubble_list`.
      if (!requested) return listActiveBubbles()
      const bubbleId = parseBubbleParticipantId(requested) ?? requested
      const bubble = store.get(bubbleId)
      if (!bubble) {
        throw new Error(tr('tool_result.bubble.missing', { id: requested }))
      }
      const lines = [
        tr('tool_result.bubble.check_header', {
          address: bubbleParticipantId(bubble.id),
          id: bubble.id,
          status: bubble.status,
          goal: bubble.goal,
          used: bubble.cycles_used,
          max: bubble.max_cycles,
          seconds: bubble.elapsedSeconds().toFixed(1),
          messages: bubble.inner_messages.length,
        }),
      ]
      if (bubble.promoted_sprite_id) {
        lines.push(
          tr('tool_result.bubble.check_promoted', {
            sprite: `sprite:${bubble.promoted_sprite_id}`,
          }),
        )
      }
      if (bubble.participant_id) {
        lines.push(
          tr('tool_result.bubble.check_participant', { participant: bubble.participant_id }),
        )
      }
      if (bubble.conversation_id) {
        lines.push(
          tr('tool_result.bubble.check_conversation', { conversation: bubble.conversation_id }),
        )
      }
      if (bubble.handoff_transparency) {
        lines.push(tr('tool_result.bubble.check_transparency'))
      }
      lines.push(
        tr('tool_result.bubble.check_context_mode', {
          mode: summarizeContextMode(bubble.context_mode),
        }),
      )
      if (bubble.context_files.length > 0) {
        lines.push(
          tr('tool_result.bubble.check_context_files', {
            files: bubble.context_files.join(', '),
          }),
        )
      }
      if (bubble.palaces.length > 0) {
        lines.push(tr('tool_result.bubble.check_palaces', { palaces: bubble.palaces.join(', ') }))
      }
      if (bubble.provider || bubble.model) {
        lines.push(
          tr('tool_result.bubble.check_model', {
            provider: bubble.provider,
            model: bubble.model,
          }),
        )
      }
      lines.push(
        tr('tool_result.bubble.check_usage', {
          input: bubble.token_usage.input_tokens,
          output: bubble.token_usage.output_tokens,
          cached: bubble.token_usage.cached_tokens,
          reasoning: bubble.token_usage.reasoning_tokens,
        }),
      )
      lines.push(tr('tool_result.bubble.check_activity', { activity: bubble.activity }))
      lines.push(
        tr('tool_result.bubble.check_tree', {
          depth: bubble.depth,
          parent: bubble.parent_id ?? tr('tool_result.bubble.tree_main'),
          root: bubble.root_id,
        }),
      )
      lines.push(
        tr('tool_result.bubble.check_workspace', {
          mode: bubble.workspace_mode,
          path: bubble.workspace_path || tr('tool_result.bubble.none'),
        }),
      )
      if (bubble.workspace_branch) {
        lines.push(
          tr('tool_result.bubble.check_workspace_branch', { branch: bubble.workspace_branch }),
        )
      }
      if (bubble.workspace_diff_stat) {
        lines.push(
          tr('tool_result.bubble.check_workspace_diff', { diff: bubble.workspace_diff_stat }),
        )
      }
      if (bubble.timeout_seconds !== null) {
        lines.push(
          tr('tool_result.bubble.check_timeout_budget', { seconds: bubble.timeout_seconds }),
        )
      }
      if (bubble.timeout_seconds !== null && bubble.loop_control) {
        lines.push(
          tr('tool_result.bubble.check_timing', {
            remaining: bubble.loop_control.remainingSeconds() ?? 0,
            cycle: bubble.loop_control.estimatedCycleSeconds(),
            reminders: bubble.wall_clock_reminders,
          }),
        )
      }
      if (bubble.max_input_tokens !== null) {
        lines.push(
          tr('tool_result.bubble.check_input_budget', {
            input: bubble.token_usage.input_tokens,
            max: bubble.max_input_tokens,
          }),
        )
      }
      if (bubble.thinking_effort) {
        lines.push(
          tr('tool_result.bubble.check_thinking_effort', { effort: bubble.thinking_effort }),
        )
      }
      if (bubble.stop_reason) {
        lines.push(tr('tool_result.bubble.check_stop_reason', { reason: bubble.stop_reason }))
      }
      if (bubble.checkpoint_count > 0) {
        lines.push(tr('tool_result.bubble.check_checkpoints', { count: bubble.checkpoint_count }))
      }
      if (bubble.resume_count > 0) {
        lines.push(tr('tool_result.bubble.check_resumes', { count: bubble.resume_count }))
      }
      if (bubble.status === 'timeout' && bubble.finished_at) {
        lines.push(
          store.timeoutResumeSeconds > 0
            ? tr('tool_result.bubble.check_resume_available')
            : tr('tool_result.bubble.check_resume_disabled'),
        )
      }
      if (bubble.partial_results.length > 0) {
        const last = bubble.partial_results.at(-1)!
        const preview = last.length > 300 ? `${last.slice(0, 300)}...` : last
        lines.push(tr('tool_result.bubble.check_latest_checkpoint', { result: preview }))
      }
      if (bubble.output_schema) {
        const schema = JSON.stringify(bubble.output_schema)
        lines.push(
          tr('tool_result.bubble.check_output_schema', {
            schema: schema.length > 500 ? `${schema.slice(0, 500)}...` : schema,
          }),
        )
      }
      if (bubble.artifacts.length > 0) {
        lines.push(tr('tool_result.bubble.check_artifacts', { count: bubble.artifacts.length }))
        for (const artifact of bubble.artifacts) {
          lines.push(
            tr('tool_result.bubble.check_artifact_item', {
              path: artifact.path,
              kind: artifact.kind
                ? tr('tool_result.bubble.artifact_kind', { kind: artifact.kind })
                : '',
              description: artifact.description
                ? tr('tool_result.bubble.artifact_description', {
                    description: artifact.description,
                  })
                : '',
            }),
          )
        }
      }
      if (bubble.result) {
        const preview =
          bubble.result.length > 500 ? `${bubble.result.slice(0, 500)}...` : bubble.result
        lines.push(tr('tool_result.bubble.check_result', { result: preview }))
      }
      if (bubble.error) {
        lines.push(tr('tool_result.bubble.check_error', { error: bubble.error }))
      }
      return lines.join('\n')
    },
  }

  const bubbleCancelTool: Tool = {
    definition: {
      name: 'bubble_cancel',
      description: '取消正在运行的泡泡。',
      parameters: {
        type: 'object',
        properties: { bubble_id: { type: 'string', description: '泡泡 ID' } },
        required: ['bubble_id'],
      },
    },
    async execute(args) {
      const bubbleId = String(args['bubble_id'] ?? '')
      if (parentBubble && !store.isDescendantOf(bubbleId, parentBubble.id)) {
        throw new Error(tr('tool_result.bubble.not_descendant', { id: bubbleId }))
      }
      const bubble = store.get(bubbleId)
      if (!bubble) {
        throw new Error(tr('tool_result.bubble.missing', { id: bubbleId }))
      }
      if (bubble.isTerminal()) {
        return tr('tool_result.bubble.already_terminal', {
          id: bubbleId,
          status: bubble.status,
        })
      }
      store.cancel(bubbleId)
      return tr('tool_result.bubble.cancelled', { id: bubbleId })
    },
  }

  const bubbleControlTool: Tool = {
    definition: {
      name: 'bubble_control',
      description:
        '实时调整一个运行中或等待中的泡泡的预算：wall-clock 时间（秒，0 表示取消）与轮次上限。延长后，最后两轮的时间提醒会重新计算。',
      parameters: {
        type: 'object',
        properties: {
          bubble_id: { type: 'string', description: '泡泡 ID。' },
          timeout_seconds: {
            type: 'number',
            description: '从现在起重新设定 wall-clock 时间预算（秒）；0 表示取消。省略则不改动。',
          },
          max_cycles: {
            type: 'integer',
            description: '新的轮次上限（含已用轮次），范围 1–50。省略则不改动。',
          },
        },
        required: ['bubble_id'],
      },
    },
    async execute(args) {
      const bubbleId = String(args['bubble_id'] ?? '')
      if (parentBubble && !store.isDescendantOf(bubbleId, parentBubble.id)) {
        throw new Error(tr('tool_result.bubble.not_descendant', { id: bubbleId }))
      }
      const bubble = store.get(bubbleId)
      if (!bubble) {
        throw new Error(tr('tool_result.bubble.missing', { id: bubbleId }))
      }
      if (bubble.isTerminal()) {
        throw new Error(
          tr('tool_result.bubble.control_terminal', { id: bubbleId, status: bubble.status }),
        )
      }
      const hasTimeout = args['timeout_seconds'] !== undefined && args['timeout_seconds'] !== null
      let timeoutSeconds: number | null = null
      if (hasTimeout) {
        timeoutSeconds = Number(args['timeout_seconds'])
        if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
          throw new Error(tr('tool_result.bubble.control_timeout_invalid'))
        }
        if (timeoutSeconds === 0) timeoutSeconds = null
      }
      const hasCycles = args['max_cycles'] !== undefined && args['max_cycles'] !== null
      let maxCycles = 0
      if (hasCycles) {
        maxCycles = Number(args['max_cycles'])
        if (
          !Number.isInteger(maxCycles) ||
          maxCycles < 1 ||
          maxCycles > BubbleMiniLoop.CYCLES_HARD_CAP
        ) {
          throw new Error(
            tr('tool_result.bubble.control_cycles_invalid', {
              max: BubbleMiniLoop.CYCLES_HARD_CAP,
            }),
          )
        }
      }
      if (!hasTimeout && !hasCycles) {
        throw new Error(tr('tool_result.bubble.control_no_change'))
      }

      if (hasTimeout) {
        if (bubble.loop_control) bubble.loop_control.setWallClock(timeoutSeconds)
        else bubble.timeout_seconds = timeoutSeconds
      }
      if (hasCycles) {
        bubble.max_cycles = bubble.loop_control
          ? bubble.loop_control.setMaxCycles(maxCycles)
          : maxCycles
      }
      store.saveSnapshot(bubble)
      return tr('tool_result.bubble.control_applied', {
        id: bubble.id,
        timeout:
          bubble.timeout_seconds === null
            ? tr('tool_result.bubble.control_no_timeout')
            : String(bubble.timeout_seconds),
        used: bubble.cycles_used,
        max: bubble.max_cycles,
      })
    },
  }

  const bubbleInspectTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'bubble_inspect',
      description:
        '分页读取一个泡泡的完整交互日志（入站消息、思考与工具调用、工具结果、记忆压缩、元信息），用于核查 bubble_check 预览之外的证据。',
      parameters: {
        type: 'object',
        properties: {
          bubble_id: { type: 'string', description: '泡泡 ID' },
          offset: {
            type: 'integer',
            description: '0-based 事件索引，默认 0。',
            default: 0,
          },
          limit: {
            type: 'integer',
            description: '本页最多返回的事件数，默认 20，上限 100。',
            default: 20,
          },
        },
        required: ['bubble_id'],
      },
    },
    async execute(args) {
      const rawId = typeof args['bubble_id'] === 'string' ? args['bubble_id'].trim() : ''
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(rawId)) {
        throw new Error(tr('tool_result.bubble.inspect_invalid_id', { id: rawId }))
      }
      const rawOffset = args['offset']
      const parsedOffset =
        rawOffset === undefined || rawOffset === null || rawOffset === '' ? 0 : Number(rawOffset)
      if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
        throw new Error(
          tr('tool_result.bubble.inspect_offset_invalid', { offset: String(rawOffset) }),
        )
      }
      const rawLimit = args['limit']
      const parsedLimit =
        rawLimit === undefined || rawLimit === null || rawLimit === ''
          ? BUBBLE_INSPECT_DEFAULT_LIMIT
          : Number(rawLimit)
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        throw new Error(tr('tool_result.bubble.inspect_limit_invalid', { limit: String(rawLimit) }))
      }
      const limit = Math.min(parsedLimit, BUBBLE_INSPECT_MAX_LIMIT)
      const logPath = logsDir
        ? path.join(logsDir, 'bubbles', `${rawId}.jsonl`)
        : path.join('data', 'logs', 'bubbles', `${rawId}.jsonl`)
      let events: Array<Record<string, unknown>> = []
      if (logsDir && existsSync(logPath)) {
        events = readBubbleLog(logPath)
      }
      if (events.length === 0) {
        const bubble = store.get(rawId)
        if (!bubble) {
          throw new Error(tr('tool_result.bubble.missing', { id: rawId }))
        }
        events = memoryFallbackEvents(bubble)
      }
      const total = events.length
      if (total === 0) return tr('tool_result.bubble.inspect_empty', { id: rawId })
      if (parsedOffset >= total) {
        return tr('tool_result.bubble.inspect_offset_out_of_range', {
          offset: parsedOffset,
          total,
        })
      }
      const end = Math.min(total, parsedOffset + limit)
      const lines: string[] = [tr('tool_result.bubble.inspect_header', { id: rawId, total })]
      for (let index = parsedOffset; index < end; index += 1) {
        const described = describeInspectEvent(events[index] ?? {})
        lines.push(
          tr('tool_result.bubble.inspect_event', {
            index,
            kind: described.kind,
            detail: described.detail,
          }),
        )
      }
      lines.push(
        tr('tool_result.bubble.inspect_page', {
          start: parsedOffset,
          end: end - 1,
          total,
        }),
      )
      lines.push(
        end < total
          ? tr('tool_result.bubble.inspect_next', { offset: end, limit })
          : tr('tool_result.bubble.inspect_last'),
      )
      return lines.join('\n')
    },
  }

  const bubbleWaitTool: Tool = {
    definition: {
      name: 'bubble_wait',
      description:
        '事件驱动地等待一个或多个泡泡结束，而不是反复轮询。mode=all 等待全部进入终态，mode=any 在至少一个进入终态时返回；超时会返回仍在运行的泡泡及各自状态、轮次、耗时和 token 用量。',
      parameters: {
        type: 'object',
        properties: {
          bubble_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: '要等待的泡泡 ID 列表（至少一个）。',
          },
          mode: {
            type: 'string',
            enum: ['all', 'any'],
            default: 'all',
            description: 'all 等待全部结束；any 在任意一个结束后返回。',
          },
          timeout_seconds: {
            type: 'number',
            description: '最长等待秒数，默认 60，上限 600。',
            default: 60,
          },
        },
        required: ['bubble_ids'],
      },
    },
    async execute(args, ctx) {
      const rawIds = Array.isArray(args['bubble_ids']) ? args['bubble_ids'] : []
      const ids = [...new Set(rawIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
      if (ids.length === 0) {
        throw new Error(tr('tool_result.bubble.wait_empty'))
      }
      const bubbles: Bubble[] = []
      for (const id of ids) {
        if (parentBubble && !store.isDescendantOf(id, parentBubble.id)) {
          throw new Error(tr('tool_result.bubble.not_descendant', { id }))
        }
        const bubble = store.get(id)
        if (!bubble) {
          throw new Error(tr('tool_result.bubble.missing', { id }))
        }
        bubbles.push(bubble)
      }
      const mode: BubbleWaitMode = args['mode'] === 'any' ? 'any' : 'all'
      const timeoutSeconds = waitSeconds(
        args['timeout_seconds'],
        BUBBLE_WAIT_DEFAULT_SECONDS,
        BUBBLE_WAIT_MAX_SECONDS,
      )
      const startedAt = Date.now()
      const outcome = await waitForBubbles(bubbles, mode, timeoutSeconds * 1000, ctx.signal)
      return describeBubbleWait(bubbles, mode, outcome, Date.now() - startedAt)
    },
  }

  const bubbleWaitInputTool: Tool = {
    definition: {
      name: 'bubble_wait_input',
      description:
        '泡泡内工具：以零轮次消耗进入 waiting 挂起态，直到收到新消息（绑定对象入站消息，或所属运行时用 communicate 发来的消息）或等待超时。等待期间不消耗轮次；超时后自动恢复运行。',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: '等待原因，用于日志与唤醒提示。',
          },
          timeout_seconds: {
            type: 'number',
            description:
              '最长等待秒数，默认 300，上限 3600。若存在 wall-clock 预算，会自动取两者较小值。',
          },
        },
        required: [],
      },
    },
    async execute() {
      throw new Error(tr('tool_result.bubble.wait_input_wrong_context'))
    },
  }

  const bubbleDoneTool: Tool = {
    definition: {
      name: 'bubble_done',
      description:
        '提交泡泡结论。checkpoint=false（默认）：提交最终结论并终止泡泡；checkpoint=true：打阶段检查点推送给主线后继续执行。最终提交可附带结构化交付物 artifacts，result 需满足创建时声明的 output_schema（如有）。',
      parameters: {
        type: 'object',
        properties: {
          result: { type: 'string', description: '本次结论' },
          checkpoint: { type: 'boolean', description: '是否打阶段检查点', default: false },
          artifacts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '交付物路径' },
                kind: { type: 'string', description: '交付物类型' },
                description: { type: 'string', description: '交付物说明' },
              },
              required: ['path'],
            },
          },
        },
        required: ['result'],
      },
    },
    async execute() {
      throw new Error(tr('tool_result.bubble.done_wrong_context'))
    },
  }

  return [
    bubbleSpawnTool,
    bubbleCheckTool,
    bubbleCancelTool,
    bubbleControlTool,
    bubbleInspectTool,
    bubbleWaitTool,
    bubbleWaitInputTool,
    bubbleDoneTool,
  ]
}
