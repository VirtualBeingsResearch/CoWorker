import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { ContentBlock, WireMessage } from '@coworker/contracts'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import type { MemoryAccess } from '@coworker/memory'
import { tr } from '@coworker/i18n'
import type { Brain } from '../brain.js'
import {
  BUBBLE_MAX_DEPTH,
  type Bubble,
  type BubbleSchemaError,
  type BubbleStopReason,
  type BubbleStore,
  normalizeBubbleArtifacts,
  validateBubbleJsonSchema,
} from './bubble.js'
import {
  createBubbleClientTool,
  createBubbleCommunicateTool,
  type BubbleHandoffNotifier,
  BubbleHandoffNotifier as DefaultBubbleHandoffNotifier,
  type HandoffCommunicateAdapter,
} from './bubbleHandoff.js'
import { buildCompletedBubbleSummary, upsertCompletedBubbleIndex } from './bubbleLogIndex.js'
import { finalizeBubbleWorkspace } from './bubbleWorkspace.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { buildContentBlocks, type IncomingEvent } from '../context/incomingContent.js'
import { InteractionLogger } from '../context/interactionLog.js'
import { getLogger } from '../logger.js'
import { writeFileAtomic } from '../runtime/overrides.js'
import { MAIN_PARTICIPANT_ID, bubbleParticipantId } from '../sprite/spriteMessaging.js'
import {
  ShortTermMemory,
  compressionUsageFields,
  createCompressionUsage,
} from '../context/shortTerm.js'
import { createTaskTools, TaskStore } from '../runtime/taskStore.js'
import type { BubblePrefixSnapshot, PromptPrefixGate } from '../context/promptPrefixGate.js'
import { createFileTools } from '../tools/builtin.js'
import type { Tool, ToolRegistry, ToolScopeHandle, ToolScopeRegistry } from '../tools/registry.js'
import { createPinnedContextTool, createSystemTools } from '../tools/systemTools.js'
import { createVisionTools } from '../tools/visionTools.js'
import type { UsageStatsStore } from '../runtime/usageStats.js'
import type { AgentState } from '../agent.js'
import { createToolInvocationObserver } from '../tools/invocationObserver.js'

const log = getLogger('core.bubbleLoop')

/** Pin that keeps the bubble's identity — its spawn goal — visible across its own compressions. */
export const BUBBLE_IDENTITY_PIN_ID = 'bubble_identity'

/**
 * A cycle is assumed to take this long until the bubble (or the usage stats of
 * its model) has shown how long its cycles really take.
 */
export const BUBBLE_DEFAULT_CYCLE_MS = 60_000
/** Shortest cycle the wall-clock reminders plan with. */
const BUBBLE_MIN_CYCLE_MS = 1_000
/** Weight of the newest cycle in the smoothed cycle duration. */
const BUBBLE_CYCLE_EWMA_ALPHA = 0.3
/** Lead the two wall-clock reminders are planned on, in cycles. */
const BUBBLE_REMINDER_LEVELS = [2, 1] as const

/** How long a failed bubble compression is skipped before retrying. */
const BUBBLE_COMPRESSION_RETRY_COOLDOWN_MS = 60_000

/** Inline character budget for one bubble tool result before it is folded. */
export const DEFAULT_BUBBLE_TOOL_RESULT_FOLD_CHARS = 16_000

/** Default and maximum wait of `bubble_wait_input`, in seconds. */
const BUBBLE_WAIT_INPUT_DEFAULT_SECONDS = 300
const BUBBLE_WAIT_INPUT_MAX_SECONDS = 3600

/** Head of a folded tool result shown inline so the model can judge its value. */
const BUBBLE_TOOL_RESULT_FOLD_PREVIEW_CHARS = 2_000

/**
 * Tools whose output must never be folded while a bubble runs. `read_file` is
 * excluded so reading a folded result can never fold again, and the bubble
 * control tools are excluded because their text is the bubble's own report.
 */
const BUBBLE_TOOL_RESULT_FOLD_SKIP = new Set([
  'read_file',
  'bubble_done',
  'bubble_wait',
  'bubble_wait_input',
  'bubble_inspect',
  'bubble_control',
])

/**
 * Short-term memory budget inherited by a bubble from the main thread or the
 * configured defaults. The bubble gets its own `ShortTermMemory`, but the same
 * compression ratios and memory-tree tuning as the main line.
 */
export interface BubbleShortTermOptions {
  maxTokens?: number
  compressRatio?: number
  treeEnabled?: boolean
  treeSpineCapFraction?: number
  treeMergeReachDepth?: number
  summaryBudgetRetries?: number
  summaryBudgetTolerance?: number
}

/** Reads the effective budget of an existing memory, for a bubble to inherit. */
export function bubbleShortTermOptionsFrom(stm: ShortTermMemory): BubbleShortTermOptions {
  return {
    maxTokens: stm.maxTokens,
    compressRatio: stm.compressRatio,
    treeEnabled: stm.treeEnabled,
    treeSpineCapFraction: stm.treeSpineCapFraction,
    treeMergeReachDepth: stm.tree.reachDepth,
    summaryBudgetRetries: stm.tree.summaryBudgetRetries,
    summaryBudgetTolerance: stm.tree.summaryBudgetTolerance,
  }
}

function normalizeToolResultFoldChars(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BUBBLE_TOOL_RESULT_FOLD_CHARS
  if (!Number.isFinite(value)) return DEFAULT_BUBBLE_TOOL_RESULT_FOLD_CHARS
  return Math.trunc(value)
}

/** Makes a tool call id safe as one path segment. */
function safeToolResultName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
  return safe || 'tool_call'
}

/** System tools that must be bound to the bubble's own brain and memory. */
const BUBBLE_SCOPED_SYSTEM_TOOLS = new Set(['switch_model', 'get_context'])

/**
 * Tools a plain bubble never runs: each one changes state owned by the parent,
 * by a sibling, or by the host's sprite roster. The bubble tree tools are
 * handled separately, since a first-level bubble gets scoped variants and only
 * the depth limit blocks them.
 */
const BUBBLE_DEFAULT_INTERCEPTS = ['set_alarm', 'cancel_alarm', 'persona', 'sprite'] as const

/** Bubble control tools governed by the nesting depth instead of the default list. */
const BUBBLE_TREE_TOOLS = [
  'bubble_spawn',
  'bubble_wait',
  'bubble_cancel',
  'bubble_control',
] as const

/**
 * Runtime state private to one bubble. It starts from the bubble brain's
 * model and counts the bubble's own cycles, so scoped tools never read or
 * write the main thread's `AgentState`.
 */
function createBubbleState(brain: Brain): AgentState {
  return {
    is_running: true,
    is_sleeping: false,
    paused: false,
    passive_mode: false,
    tick: false,
    idle_sleep_seconds: 0,
    current_provider: brain.currentProvider,
    current_model: brain.currentModel,
    cycle_count: 0,
    setup_mode: false,
    restart_requested: false,
  }
}

export function bubbleBaseIntercepts(): Record<string, string> {
  return {
    sleep: tr('bubble.intercept_sleep'),
    restart_self: tr('bubble.intercept_restart'),
    clear_short_term_memory: tr('bubble.intercept_clear'),
    compress_memory: tr('bubble.intercept_compress'),
  }
}

function describeSchemaError(error: BubbleSchemaError): string {
  switch (error.code) {
    case 'type':
      return tr('bubble.output_schema_error_type', {
        path: error.path,
        expected: error.expected ?? '',
        actual: error.actual ?? '',
      })
    case 'required':
      return tr('bubble.output_schema_error_required', {
        path: error.path,
        key: error.expected ?? '',
      })
    case 'enum':
      return tr('bubble.output_schema_error_enum', {
        path: error.path,
        values: error.value ?? '',
      })
    case 'additional_property':
      return tr('bubble.output_schema_error_additional_property', {
        path: error.path,
        key: error.expected ?? '',
      })
    case 'min_length':
      return tr('bubble.output_schema_error_min_length', {
        path: error.path,
        limit: error.limit ?? 0,
      })
    case 'max_length':
      return tr('bubble.output_schema_error_max_length', {
        path: error.path,
        limit: error.limit ?? 0,
      })
    case 'minimum':
      return tr('bubble.output_schema_error_minimum', {
        path: error.path,
        limit: error.limit ?? 0,
      })
    case 'maximum':
      return tr('bubble.output_schema_error_maximum', {
        path: error.path,
        limit: error.limit ?? 0,
      })
    case 'min_items':
      return tr('bubble.output_schema_error_min_items', {
        path: error.path,
        limit: error.limit ?? 0,
      })
    case 'max_items':
      return tr('bubble.output_schema_error_max_items', {
        path: error.path,
        limit: error.limit ?? 0,
      })
    case 'pattern':
      return tr('bubble.output_schema_error_pattern', {
        path: error.path,
        pattern: error.value ?? '',
      })
    default:
      return tr('bubble.output_schema_error_unknown', { path: error.path })
  }
}

function describeSchemaErrors(errors: BubbleSchemaError[]): string {
  return errors.map((error) => `- ${describeSchemaError(error)}`).join('\n')
}

export function buildMergeMessage(bubble: Bubble): string {
  const statusMap: Record<string, string> = {
    done: tr('bubble.status_done'),
    timeout: tr('bubble.status_timeout'),
    error: tr('bubble.status_error'),
    cancelled: tr('bubble.status_cancelled'),
    interrupted: tr('bubble.status_interrupted'),
    promoted: tr('bubble.status_promoted'),
  }
  const timeoutLabel =
    bubble.stop_reason === 'wall_clock'
      ? tr('bubble.status_timeout_wall_clock')
      : bubble.stop_reason === 'max_input_tokens'
        ? tr('bubble.status_timeout_max_input_tokens')
        : statusMap['timeout']
  const statusLabel =
    bubble.status === 'timeout' ? timeoutLabel : (statusMap[bubble.status] ?? bubble.status)
  const lines = [
    tr('bubble.merge_header', {
      id: bubble.id,
      status: statusLabel,
      cycles: bubble.cycles_used,
      seconds: bubble.elapsedSeconds().toFixed(1),
    }),
    tr('bubble.merge_goal', { goal: bubble.goal }),
  ]
  if (bubble.participant_id) {
    lines.push(tr('bubble.merge_participant', { participant: bubble.participant_id }))
  }
  if (bubble.conversation_id) {
    lines.push(tr('bubble.merge_conversation', { conversation: bubble.conversation_id }))
  }
  if (bubble.checkpoint_count > 0) {
    lines.push(tr('bubble.merge_checkpoints', { count: bubble.checkpoint_count }))
  }
  if (bubble.resume_count > 0) {
    lines.push(tr('bubble.merge_resumes', { count: bubble.resume_count }))
  }
  lines.push(
    tr('bubble.merge_usage', {
      input: bubble.token_usage.input_tokens,
      output: bubble.token_usage.output_tokens,
      cached: bubble.token_usage.cached_tokens,
      reasoning: bubble.token_usage.reasoning_tokens,
    }),
  )
  lines.push(tr('bubble.merge_activity', { activity: bubble.last_activity }))
  if (bubble.workspace_mode !== 'shared') {
    lines.push(
      tr('bubble.merge_workspace', {
        mode: bubble.workspace_mode,
        path: bubble.workspace_path || tr('tool_result.bubble.none'),
      }),
    )
    if (bubble.workspace_branch) {
      lines.push(tr('bubble.merge_workspace_branch', { branch: bubble.workspace_branch }))
    }
    if (bubble.workspace_diff_stat) {
      lines.push(tr('bubble.merge_workspace_diff', { diff: bubble.workspace_diff_stat }))
    }
  }
  if (bubble.stop_reason === 'wall_clock') {
    lines.push(tr('bubble.merge_timeout_wall_clock', { seconds: bubble.timeout_seconds ?? 0 }))
  } else if (bubble.stop_reason === 'max_input_tokens') {
    lines.push(
      tr('bubble.merge_timeout_max_input_tokens', {
        input: bubble.token_usage.input_tokens,
        max: bubble.max_input_tokens ?? 0,
      }),
    )
  }
  lines.push('---')

  const cycleSummaries: string[] = []
  let cycleNum = 1
  for (const msg of bubble.inner_messages) {
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const toolNames = msg.tool_calls.map((tc) => {
        const fn = tc['function'] as Record<string, unknown> | undefined
        return String(fn?.['name'] ?? '?')
      })
      cycleSummaries.push(
        tr('bubble.merge_cycle', {
          cycle: cycleNum,
          tools: toolNames.join(', '),
        }),
      )
      cycleNum += 1
    }
  }
  if (cycleSummaries.length > 0) {
    lines.push(tr('bubble.merge_process'))
    lines.push(...cycleSummaries.slice(0, 10))
    if (cycleSummaries.length > 10) {
      lines.push(tr('bubble.merge_more_cycles', { count: cycleSummaries.length }))
    }
    lines.push('---')
  }

  if (bubble.partial_results.length > 0) {
    lines.push(tr('bubble.merge_partial', { count: bubble.partial_results.length }))
    bubble.partial_results.forEach((pr, idx) => {
      const preview = pr.length > 200 ? `${pr.slice(0, 200)}...` : pr
      lines.push(tr('bubble.merge_partial_item', { index: idx + 1, result: preview }))
    })
    lines.push('---')
  }

  if (bubble.artifacts.length > 0) {
    lines.push(tr('bubble.merge_artifacts', { count: bubble.artifacts.length }))
    for (const artifact of bubble.artifacts) {
      lines.push(
        tr('bubble.merge_artifact_item', {
          path: artifact.path,
          kind: artifact.kind ? tr('bubble.merge_artifact_kind', { kind: artifact.kind }) : '',
          description: artifact.description
            ? tr('bubble.merge_artifact_description', { description: artifact.description })
            : '',
        }),
      )
    }
    lines.push('---')
  }

  if (bubble.error) {
    lines.push(tr('bubble.merge_error', { error: bubble.error }))
  }
  lines.push(
    bubble.result
      ? tr('bubble.merge_result', { result: bubble.result })
      : tr('bubble.merge_no_result'),
  )
  return lines.join('\n')
}

/**
 * Builds the bubble-control tools a parent bubble hands to its children. The
 * factory receives the live loop state so a child forks the parent's memory
 * rather than the main line's.
 */
export type BubbleNestedToolsFactory = (bubble: Bubble, stm: ShortTermMemory) => Tool[]

export interface BubbleMiniLoopOptions {
  bubble: Bubble
  brain: Brain
  toolRegistry: ToolRegistry
  systemPrompt: string
  bubbleStore: BubbleStore
  inboxWatcher: InboxWatcher
  logsDir?: string
  taskStoreOverride?: TaskStore | null
  memory?: MemoryAccess | null
  communicateAdapter?: HandoffCommunicateAdapter | null
  maintainPlaceholders?: () => Promise<void>
  workspaceRoot?: string
  usageStats?: UsageStatsStore | null
  /**
   * Tool-scope registry the bubble's scope binds through. Plugin-provided
   * tools (code execution, browser sessions) attach to the bubble's scoped
   * registry view and are torn down when the bubble ends.
   */
  toolScopes?: ToolScopeRegistry | null
  /**
   * Longest image edge the bubble's `visual_analyze` sends to the vision
   * model. The main thread's tool is rebuilt on the bubble's brain, so its
   * limit has to be passed again or the configured one is lost.
   */
  imageMaxDimension?: number
  /**
   * Hard timeout of the bubble's code jobs: the main thread's
   * `AGENT__CODE_HARD_TIMEOUT`. The bubble has a job runner of its own, so the
   * configured limit has to be passed again or the runner keeps its default.
   */
  codeHardTimeoutMs?: number
  /** Short-term memory budget and compression tuning the bubble inherits. */
  shortTermOptions?: BubbleShortTermOptions
  /**
   * Inline character budget for one bubble tool result; longer plain-text
   * results are written to disk and replaced by a folded pointer. `<= 0`
   * disables folding.
   */
  toolResultFoldChars?: number
  /**
   * Scoped bubble-control tools for a first-level bubble's children. Absent
   * when the loop is constructed directly, in which case the bubble keeps the
   * old no-nesting intercepts.
   */
  nestedTools?: BubbleNestedToolsFactory | null
  /**
   * Live channel metadata (registry-implemented) used to localize external
   * channel source labels in bubble inbox turns.
   */
  channelMeta?: ChannelMetadataQuery
  /**
   * Wall-clock source of the budget logic. Tests advance it instead of
   * waiting; production uses `Date.now`.
   */
  clock?: () => number
  /**
   * Internal address of the runtime that owns this bubble, which the bubble
   * reports to through `communicate`: `main` for the main line,
   * `sprite:<id>` for a sprite. Defaults to `main`; a nested bubble reports
   * to `bubble:<parent>` regardless.
   */
  ownerAddress?: string
  /**
   * Communicate targets a subconscious mode bubble may reach, on top of the
   * sealed default: the owning runtime line (`main`) and vetted per-owner
   * internal service addresses (e.g. `attention:control`). The owner,
   * everything else internal, and all external channels stay refused for mode
   * bubbles unless opened here.
   */
  allowedCommunicateAddresses?: readonly string[]
  /** Parent runtime's PromptPrefixGate used to freeze/inherit the bubble's prefix snapshot. */
  prefixGate?: PromptPrefixGate | null
  /** Optional bounded barrier awaiting in-flight plugin host mutations before each bubble turn. */
  waitForPluginSettled?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
  /** Explicit override for whether turn 1 may inherit the parent's frozen prefix epoch. */
  inheritParentEpoch?: boolean
}

/**
 * Isolated Bubble execution loop matching `src/coworker/agent/bubble_loop.py`.
 */
export class BubbleMiniLoop {
  static readonly CYCLES_HARD_CAP = 50

  protected readonly bubble: Bubble
  protected readonly brain: Brain
  protected readonly tools: ToolRegistry
  protected readonly systemPrompt: string
  protected readonly store: BubbleStore
  protected readonly inboxWatcher: InboxWatcher
  protected readonly logsDir: string
  protected readonly taskStoreOverride: TaskStore | null
  protected readonly memory: MemoryAccess | null
  protected readonly communicateAdapter: HandoffCommunicateAdapter | null
  protected readonly handoffNotifier: BubbleHandoffNotifier
  protected readonly bubbleCommunicateTool: Tool | null
  protected readonly maintainPlaceholdersFn: (() => Promise<void>) | null
  protected readonly workspaceRoot?: string
  protected readonly usageStats: UsageStatsStore | null
  protected readonly toolScopes: ToolScopeRegistry | null
  protected readonly imageMaxDimension?: number
  protected readonly codeHardTimeoutMs: number | undefined
  protected readonly shortTermOptions: BubbleShortTermOptions
  protected readonly toolResultFoldChars: number
  protected readonly nestedToolsFactory: BubbleNestedToolsFactory | null
  protected readonly prefixGate: PromptPrefixGate | null
  protected readonly waitForPluginSettledFn:
    ((options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>) | null
  protected readonly inheritParentEpochOption: boolean | undefined

  protected stm: ShortTermMemory | null = null
  private activeSystemPrompt: string
  private activeFrozenToolNames: ReadonlySet<string> = new Set()
  private activeDisabledMessages: ReadonlyMap<string, () => string> = new Map()
  protected ilog: InteractionLogger | null = null
  protected logPath: string | null = null
  /** Tool scope of the running pass; released when the bubble ends. */
  protected toolScope: ToolScopeHandle | null = null
  /** State seen by the bubble's scoped system tools; never the main thread's. */
  protected bubbleState: AgentState | null = null
  private unsubscribeUsage: (() => void) | null = null
  /** Input tokens the provider reported for the latest bubble request. */
  private lastObservedInputTokens = 0
  /** Backoff after a failed inline compression, so a bad summary cannot spin. */
  private compressRetryAtMs = 0
  /** Wall-clock deadline of the current run, or `null` without a budget. */
  private wallClockDeadlineMs: number | null = null
  private wallClockTimer: ReturnType<typeof setTimeout> | null = null
  /** Set only by the wall-clock timer, so an abort is not reported as a cancel. */
  private wallClockTimedOut = false
  /** Remaining output-schema self-corrections; one correction is allowed. */
  private outputSchemaCorrectionsLeft = 1
  /**
   * Identity text of this bubble's own identity message in the primary, or
   * `null` before the first one is appended.
   */
  private renderedIdentity: string | null = null
  /** Wall-clock source of the budget logic. */
  private readonly clock: () => number
  /** Working time of the current cycle so far, without waits. */
  private cycleStartedAtMs = 0
  private waitedMsThisCycle = 0
  /** Whether a wall-clock reminder was injected at the top of this cycle. */
  private timeReminderInjectedThisCycle = false
  /** Internal address the bubble reports to when it is not nested. */
  private readonly ownerAddress: string
  /** Live channel metadata for external channel source labels. */
  private readonly channelMeta: ChannelMetadataQuery | undefined

  constructor(options: BubbleMiniLoopOptions) {
    this.bubble = options.bubble
    this.brain = options.brain
    this.tools = options.toolRegistry
    this.systemPrompt = options.systemPrompt
    this.store = options.bubbleStore
    this.inboxWatcher = options.inboxWatcher
    this.logsDir = options.logsDir ?? path.join('data', 'logs')
    this.taskStoreOverride = options.taskStoreOverride ?? null
    this.memory = options.memory ?? null
    this.communicateAdapter = options.communicateAdapter ?? null
    this.handoffNotifier = new DefaultBubbleHandoffNotifier(this.communicateAdapter)
    this.ownerAddress = options.ownerAddress?.trim() || MAIN_PARTICIPANT_ID
    // `communicate` is scoped, never intercepted: every bubble can report to
    // the runtime that owns it and instruct its own descendants, and a bound
    // bubble can also reply to its participant.
    const inheritedCommunicate = this.tools.get('communicate')
    this.bubbleCommunicateTool = inheritedCommunicate
      ? createBubbleCommunicateTool(
          inheritedCommunicate,
          this.bubble,
          {
            ownerAddress: this.ownerAddress,
            sendToOwner: (message, conversationId) => this.sendToOwner(message, conversationId),
            sendToDescendant: (bubbleId, message) => this.sendToDescendant(bubbleId, message),
            isOwnDescendant: (bubbleId) => this.isOwnDescendant(bubbleId),
            allowedServiceAddresses: options.allowedCommunicateAddresses,
          },
          this.communicateAdapter,
          this.handoffNotifier,
        )
      : null
    this.maintainPlaceholdersFn = options.maintainPlaceholders ?? null
    this.workspaceRoot = options.workspaceRoot
    this.usageStats = options.usageStats ?? null
    this.toolScopes = options.toolScopes ?? null
    this.imageMaxDimension = options.imageMaxDimension
    this.codeHardTimeoutMs = options.codeHardTimeoutMs
    this.shortTermOptions = options.shortTermOptions ?? {}
    this.toolResultFoldChars = normalizeToolResultFoldChars(options.toolResultFoldChars)
    this.nestedToolsFactory = options.nestedTools ?? null
    this.prefixGate = options.prefixGate ?? null
    this.waitForPluginSettledFn = options.waitForPluginSettled ?? null
    this.inheritParentEpochOption = options.inheritParentEpoch
    this.activeSystemPrompt = options.systemPrompt
    this.channelMeta = options.channelMeta
    this.clock = options.clock ?? (() => Date.now())
  }

  protected toolIntercepts(): Record<string, string> {
    const intercepts = bubbleBaseIntercepts()
    for (const name of BUBBLE_DEFAULT_INTERCEPTS) {
      intercepts[name] = tr(`bubble.intercept_${name}`)
    }
    if (this.bubble.depth >= BUBBLE_MAX_DEPTH) {
      intercepts['bubble_spawn'] = tr('bubble.depth_limit_spawn', { max: BUBBLE_MAX_DEPTH })
      intercepts['bubble_wait'] = tr('bubble.depth_limit_wait', { max: BUBBLE_MAX_DEPTH })
      intercepts['bubble_cancel'] = tr('bubble.depth_limit_cancel', { max: BUBBLE_MAX_DEPTH })
      intercepts['bubble_control'] = tr('bubble.depth_limit_control', { max: BUBBLE_MAX_DEPTH })
    } else if (!this.nestedToolsFactory || this.bubble.mode) {
      // A loop built without scoped child tools (or a subconscious mode bubble)
      // keeps the pre-tree boundary instead of forking the main context.
      for (const name of BUBBLE_TREE_TOOLS) {
        intercepts[name] = tr(`bubble.intercept_${name}`)
      }
    }
    // A client tool belongs to the participant that called in; an unbound
    // bubble has no such participant to dispatch for. `communicate` itself
    // stays available: it is scoped to internal addresses and, when the
    // bubble is bound, to its participant.
    if (!this.bubble.participant_id) {
      intercepts['call_client_tool'] = tr('bubble.intercept_client_tool')
    }
    return intercepts
  }

  protected logFilename(bubble: Bubble): string {
    return `${bubble.id}.jsonl`
  }

  protected buildIdentityContent(bubble: Bubble): string {
    let external: string
    if (bubble.participant_id) {
      const conversation = bubble.conversation_id
        ? tr('bubble.bound_conversation', { conversation: bubble.conversation_id })
        : ''
      external = tr('bubble.bound', {
        participant: bubble.participant_id,
        conversation,
      })
      if (bubble.handoff_transparency) {
        external += tr('bubble.handoff_transparency')
      }
    } else {
      external = tr('bubble.unbound')
    }
    const identity = tr('bubble.identity', {
      id: bubble.id,
      goal: bubble.goal,
      max_cycles: bubble.max_cycles,
      // A nested bubble reports to its parent; the address is the one to copy.
      owner: bubble.parent_id ? bubbleParticipantId(bubble.parent_id) : this.ownerAddress,
      external,
    })
    const nestedIdentity = bubble.parent_id
      ? tr('bubble.nested_identity', {
          parent: bubble.parent_id,
          depth: bubble.depth,
          max_depth: BUBBLE_MAX_DEPTH,
        })
      : ''
    if (!bubble.output_schema) return `${identity}${nestedIdentity}`
    return `${identity}${nestedIdentity}\n\n${tr('bubble.output_schema_guidance', {
      schema: JSON.stringify(bubble.output_schema, null, 2),
    })}`
  }

  async run(): Promise<void> {
    const bubble = this.bubble
    // The creation event precedes workspace binding and participant setup; this
    // second snapshot carries the finalized attributes. A resumed run already
    // announced itself through `resumed`, so it must not look freshly spawned.
    if (bubble.resume_count === 0) {
      this.store.emitEvent('spawned', bubble, { phase: 'started' })
    }
    // A run gets a fresh wall-clock window, so reminders of an earlier run do
    // not count against it.
    bubble.wall_clock_reminders = 0
    bubble.loop_control = {
      setWallClock: (seconds) => this.setWallClockBudget(seconds),
      setMaxCycles: (max) => this.setCycleBudget(max),
      remainingSeconds: () => {
        const remaining = this.wallClockRemainingMs()
        return remaining === null ? null : Math.round(remaining / 100) / 10
      },
      estimatedCycleSeconds: () => Math.round(this.estimatedCycleMs() / 100) / 10,
    }
    this.startWallClockTimer()
    try {
      await this.runInner()
    } catch (err) {
      if (this.wallClockTimedOut) {
        // A wall-clock expiry aborts the in-flight call, but it is a timeout,
        // never a manual cancellation.
        bubble.error = bubble.error || this.wallClockTimeoutMessage()
        await this.autoSummarize(this.stm, 'wall_clock')
        log.info(`Bubble ${bubble.id} hit its wall-clock timeout`)
      } else if (bubble.status === 'promoted') {
        // Promotion owns the terminal state; aborting the in-flight call must
        // not rewrite it as a cancellation or error.
        log.info(`Bubble ${bubble.id} stopped because it was promoted to a sprite`)
      } else if (bubble.controller.signal.aborted || bubble.status === 'cancelled') {
        bubble.status = 'cancelled'
        bubble.error = bubble.error || tr('bubble.cancelled')
        log.info(`Bubble ${bubble.id} cancelled`)
      } else {
        bubble.status = 'error'
        bubble.error = err instanceof Error ? err.message : String(err)
        log.error(`Bubble ${bubble.id} failed`, err)
        // Keep the original error and rescue whatever progress already exists.
        await this.rescueAfterError()
      }
    } finally {
      bubble.loop_control = null
      this.clearWallClockTimer()
      this.captureStmState()
      bubble.setActivity('idle')
      if (bubble.isTerminal() && !bubble.finished_at) {
        bubble.finished_at = new Date()
      }
      // The final state is persisted before any async cleanup, so a crash in
      // between still leaves a resumable terminal snapshot.
      this.store.saveSnapshot(bubble)
      await this.cleanupScope()
      await this.persistLog()
      if (bubble.isTerminal()) {
        this.usageStats?.recordBubbleOutcome({
          scope: this.usageScope(),
          status: bubble.status,
          cycles: bubble.cycles_used,
          elapsedSeconds: bubble.elapsedSeconds(),
          resumed: bubble.resume_count > 0,
          maxCyclesReached: bubble.status === 'timeout',
        })
      }
      await this.autoMerge()
    }
  }

  private wallClockTimeoutMessage(): string {
    return tr('bubble.wall_clock_timeout', { seconds: this.bubble.timeout_seconds ?? 0 })
  }

  /**
   * Arms the wall-clock hard limit for one run. Expiry aborts the in-flight
   * model or tool call; the run settles as `timeout` (never `cancelled`) and
   * gets a best-effort summary on an independent signal.
   */
  private startWallClockTimer(): void {
    const seconds = this.bubble.timeout_seconds
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return
    this.armWallClockTimer(this.clock() + Math.max(1, Math.round(seconds * 1000)))
  }

  /** Arms the hard limit against an absolute deadline, in milliseconds. */
  private armWallClockTimer(deadlineMs: number): void {
    this.clearWallClockTimer()
    this.wallClockDeadlineMs = deadlineMs
    this.wallClockTimer = setTimeout(
      () => this.expireWallClock(),
      Math.max(0, deadlineMs - this.clock()),
    )
    this.wallClockTimer.unref?.()
  }

  /** `bubble_control`: re-arms the wall-clock budget from now; `null` removes it. */
  private setWallClockBudget(seconds: number | null): void {
    this.clearWallClockTimer()
    this.bubble.timeout_seconds = seconds
    this.bubble.wall_clock_reminders = 0
    this.wallClockDeadlineMs = null
    if (seconds === null) return
    this.armWallClockTimer(this.clock() + Math.max(1, Math.round(seconds * 1000)))
  }

  /** `bubble_control`: applies a new cycle budget, within the hard cap. */
  private setCycleBudget(max: number): number {
    const applied = Math.max(1, Math.min(Math.trunc(max), BubbleMiniLoop.CYCLES_HARD_CAP))
    this.bubble.max_cycles = applied
    if (this.stm) this.refreshIdentityPin(this.stm)
    return applied
  }

  private expireWallClock(): void {
    this.wallClockTimer = null
    const bubble = this.bubble
    if (bubble.isTerminal()) return
    this.wallClockTimedOut = true
    bubble.error = this.wallClockTimeoutMessage()
    try {
      bubble.controller.abort(new Error(bubble.error))
    } catch {
      // An already-aborted controller is fine.
    }
  }

  private clearWallClockTimer(): void {
    if (this.wallClockTimer) {
      clearTimeout(this.wallClockTimer)
      this.wallClockTimer = null
    }
  }

  /** Milliseconds left before the run's wall-clock deadline, or `null`. */
  private wallClockRemainingMs(): number | null {
    if (this.wallClockDeadlineMs === null) return null
    return Math.max(0, this.wallClockDeadlineMs - this.clock())
  }

  /**
   * Usage stats scope of this run: `subconscious` for a subconscious-mode
   * bubble, `bubble` otherwise. One canonical bucket so the LLM tokens, tools,
   * skills, and run outcomes of every subconscious mode aggregate together.
   */
  private usageScope(): 'bubble' | 'subconscious' {
    return this.bubble.mode ? 'subconscious' : 'bubble'
  }

  /**
   * How long one cycle of this bubble takes: its own smoothed history, else
   * the lifetime average of its model in its usage scope (falling back to the
   * `bubble` scope until the subconscious scope has samples), else a default.
   */
  private estimatedCycleMs(): number {
    const bubble = this.bubble
    if (bubble.avg_cycle_ms !== null) return Math.max(BUBBLE_MIN_CYCLE_MS, bubble.avg_cycle_ms)
    const scopes: readonly ('bubble' | 'subconscious')[] =
      this.usageScope() === 'subconscious' ? ['subconscious', 'bubble'] : ['bubble']
    for (const scope of scopes) {
      const stats = this.usageStats?.averageThinkingSeconds(
        scope,
        this.brain.currentProvider,
        this.brain.currentModel,
      )
      if (stats !== null && stats !== undefined && stats > 0) {
        return Math.max(BUBBLE_MIN_CYCLE_MS, Math.round(stats * 1000))
      }
    }
    return BUBBLE_DEFAULT_CYCLE_MS
  }

  /**
   * Which wall-clock reminder the budget calls for: `0` none, `1` the last two
   * cycles are left, `2` only the last one. Without a wall-clock budget it is
   * always `0`.
   */
  private wallClockReminderLevel(): 0 | 1 | 2 {
    const remaining = this.wallClockRemainingMs()
    if (remaining === null) return 0
    const cyclesLeft = remaining / this.estimatedCycleMs()
    if (cyclesLeft <= BUBBLE_REMINDER_LEVELS[1]) return 2
    if (cyclesLeft <= BUBBLE_REMINDER_LEVELS[0]) return 1
    return 0
  }

  /** Folds one finished cycle into the smoothed cycle duration. */
  private recordCycleDuration(activeMs: number): void {
    const bubble = this.bubble
    const duration = Math.max(0, activeMs)
    bubble.avg_cycle_ms =
      bubble.avg_cycle_ms === null
        ? duration
        : Math.round(
            bubble.avg_cycle_ms * (1 - BUBBLE_CYCLE_EWMA_ALPHA) +
              duration * BUBBLE_CYCLE_EWMA_ALPHA,
          )
  }

  /**
   * Parks for an admin pause. The wall-clock budget measures work, not waiting,
   * so the time spent parked is added to the deadline afterwards.
   */
  private async parkWhilePaused(): Promise<void> {
    const bubble = this.bubble
    if (!this.store.paused || bubble.controller.signal.aborted) {
      await this.store.waitWhilePaused(bubble.controller.signal)
      return
    }
    const parkedAt = this.clock()
    await this.store.waitWhilePaused(bubble.controller.signal)
    const parkedMs = Math.max(0, this.clock() - parkedAt)
    if (parkedMs > 0 && this.wallClockDeadlineMs !== null && !bubble.controller.signal.aborted) {
      this.armWallClockTimer(this.wallClockDeadlineMs + parkedMs)
    }
  }

  /** Whether the bubble's cumulative input tokens have reached its soft limit. */
  private maxInputBudgetReached(): boolean {
    const max = this.bubble.max_input_tokens
    return (
      this.bubble.cycles_used > 0 &&
      typeof max === 'number' &&
      Number.isFinite(max) &&
      max > 0 &&
      this.bubble.token_usage.input_tokens >= max
    )
  }

  private async runInner(): Promise<void> {
    const bubble = this.bubble
    let maxCycles = Math.min(bubble.max_cycles, BubbleMiniLoop.CYCLES_HARD_CAP)

    const stm = new ShortTermMemory(undefined, this.shortTermOptions)
    const identityContent = this.buildIdentityContent(bubble)
    // After an internal compression the live primary is a suffix of the old
    // one, so restoring `forked_context` and appending `inner_messages` again
    // would duplicate (or resurrect) messages the bubble already summarized.
    const restoringCompressed = bubble.stm_compressed && bubble.compressed_context !== null
    stm.setMessages(restoringCompressed ? bubble.compressed_context! : bubble.forked_context)
    stm.setPinnedItems(bubble.pinned_items)
    // The identity is a pin so it comes back after a compression pushed the
    // original message into the memory tree. Registering it before the first
    // `think` does not alter the forked prompt or tool schemas.
    // A resumed primary still shows the identity text the snapshot pinned.
    this.renderedIdentity =
      bubble.pinned_items.find((item) => item.pin_id === BUBBLE_IDENTITY_PIN_ID)?.content ?? null
    stm.pin(BUBBLE_IDENTITY_PIN_ID, tr('bubble.identity_pin_label'), identityContent, {
      systemManaged: true,
    })
    if (bubble.forked_tree.length > 0) {
      stm.setTreeNodes(bubble.forked_tree)
    }
    if (restoringCompressed) {
      // A resume may start after a compression that removed the original
      // identity and ended before the next cycle could reinject it.
      stm.reinjectMissingPins()
    } else {
      stm.append({
        role: 'system',
        content: identityContent,
        pin_id: BUBBLE_IDENTITY_PIN_ID,
      })
      this.renderedIdentity = identityContent
      if (bubble.inner_messages.length > 0) {
        for (const m of bubble.inner_messages) {
          stm.append(m)
        }
      }
    }
    let resumeNotice = ''
    if (bubble.resume_count > 0) {
      // Name the state the resume actually started from; only a timeout bubble
      // reached a cycle limit before stopping.
      const resumeKey =
        bubble.previous_status === 'done'
          ? 'bubble.resume_done'
          : bubble.previous_status === 'error'
            ? 'bubble.resume_error'
            : bubble.previous_status === 'interrupted'
              ? 'bubble.resume_interrupted'
              : 'bubble.resume_timeout'
      resumeNotice = tr(resumeKey, {
        count: bubble.resume_count,
        max_cycles: maxCycles,
      })
      stm.append({ role: 'user', content: resumeNotice })
    }
    this.stm = stm

    const logFile = path.join(this.logsDir, 'bubbles', this.logFilename(bubble))
    this.logPath = logFile
    mkdirSync(path.dirname(logFile), { recursive: true })
    const ilog = new InteractionLogger(logFile)
    this.ilog = ilog
    // Summary and vision calls made for this bubble go to its own log, as the
    // parent's listeners are notified with a bubble origin and skip them.
    this.unsubscribeUsage = this.brain.onUsage((evt) => {
      if (evt.origin === 'bubble') return
      if (evt.scope === 'summary') {
        // Summary and vision calls are made for this bubble, so their tokens
        // count towards it and its activity names the step they belong to. The
        // bubble's own `think` calls are counted where their response returns.
        bubble.recordTokenUsage(evt.usage)
        bubble.setActivity('summarizing')
        ilog.logSummaryLlmResponse({
          provider: evt.provider,
          model: evt.model,
          usage: evt.usage,
          contextHint: evt.contextHint,
          reasoningContent: evt.reasoningContent ?? null,
          thinking: evt.thinking ?? null,
          thinkingEffort: evt.thinkingEffort ?? null,
        })
      } else if (evt.scope === 'vision') {
        bubble.recordTokenUsage(evt.usage)
        bubble.setActivity('tool:visual_analyze')
        ilog.logVisionLlmResponse({
          provider: evt.provider,
          model: evt.model,
          usage: evt.usage,
          label: evt.label,
          reasoningContent: evt.reasoningContent ?? null,
          thinking: evt.thinking ?? null,
          thinkingEffort: evt.thinkingEffort ?? null,
        })
      }
    })

    ilog.logMessageIn({
      participant_id: 'system',
      content: identityContent,
      source: 'bubble',
    })
    if (resumeNotice) {
      ilog.logMessageIn({
        participant_id: 'system',
        content: resumeNotice,
        source: 'bubble',
      })
    }
    if (bubble.palace_injection) {
      ilog.logPalaceInjection(bubble.palace_injection)
      // Mounting a palace loads its critical skills without a `get_skill` call.
      const scopeName = this.usageScope()
      for (const skillName of bubble.palace_injection.critical_skills) {
        this.usageStats?.recordSkillLoad({
          skillName,
          mode: 'automatic',
          scope: scopeName,
        })
      }
    }

    // The inherited file and code tools belong to the main workspace. A bubble
    // with its own root (worktree/tempdir, or a nested bubble sharing a parent
    // worktree) rebuilds them so every read, write, search, and job stays
    // inside that root; `<logsDir>` stays readable for folded tool results.
    const inheritedWorkspaceRoot = this.workspaceRoot
    const ownWorkspaceRoot = this.bubble.workspace_path.trim()
    const ownWorkspaceUsable = Boolean(ownWorkspaceRoot) && existsSync(ownWorkspaceRoot)
    const effectiveWorkspaceRoot = ownWorkspaceUsable
      ? path.resolve(ownWorkspaceRoot)
      : inheritedWorkspaceRoot
    const isolatedMode =
      this.bubble.workspace_mode === 'worktree' || this.bubble.workspace_mode === 'tempdir'
    const ownRootDiffers =
      ownWorkspaceUsable &&
      path.resolve(ownWorkspaceRoot) !== path.resolve(inheritedWorkspaceRoot ?? process.cwd())
    const rebuildFileTools = ownWorkspaceUsable && (isolatedMode || ownRootDiffers)
    if (!ownWorkspaceUsable && this.bubble.workspace_mode !== 'shared') {
      log.warn(
        `Bubble ${bubble.id} workspace ${this.bubble.workspace_path} is missing; falling back to the parent workspace`,
      )
    }
    const taskStore = this.taskStoreOverride ?? new TaskStore(':memory:')
    const bubbleVisionTools = this.tools.get('visual_analyze')
      ? createVisionTools({
          brain: this.brain,
          inbox: this.inboxWatcher,
          allowBlock: true,
          workspaceRoot: effectiveWorkspaceRoot,
          imageMaxDimension: this.imageMaxDimension,
        }).filter((t) => t.definition.name === 'visual_analyze')
      : []
    // `switch_model` and `get_context` close over a brain, a state and a
    // short-term memory. Bound to the main thread's objects they would let a
    // bubble switch the main thread's model and report its context, so they
    // are rebuilt on the bubble's own (`core/tool_scope.py`).
    const bubbleState = createBubbleState(this.brain)
    this.bubbleState = bubbleState
    const scopedSystemTools = createSystemTools({
      brain: this.brain,
      shortTerm: stm,
      state: bubbleState,
      inbox: this.inboxWatcher,
    }).filter(
      (tool) =>
        BUBBLE_SCOPED_SYSTEM_TOOLS.has(tool.definition.name) &&
        this.tools.get(tool.definition.name) !== undefined,
    )
    // A bubble has no inbox of its own, as Python's `ToolScope(inbox=None)`:
    // wired to the main thread's, a late job would report there, to a thread
    // that never started it and cannot look the job up. The bubble polls its
    // own job store instead, or waits with `block=true`.
    // An inherited `call_client_tool` dispatches into a client's HTTP turn. A
    // bound bubble pins it to its own participant and conversation, the way
    // `communicate` is pinned by `createBubbleCommunicateTool`. The pin stays
    // correct for the whole run: it resolves the source tool through the
    // parent registry on every call, so a channel plugin disabled mid-run
    // stops dispatching instead of executing a stale tool, and a bound bubble
    // whose source was absent at start intercepts the name so a plugin enabled
    // mid-run can never leak an unpinned tool through the parent table.
    const inheritedClientTool = this.tools.get('call_client_tool')
    let bubbleClientTool: Tool | null = null
    if (bubble.participant_id && inheritedClientTool) {
      const clientToolSource = (): Tool | undefined => this.tools.get('call_client_tool')
      const liveClientSource: Tool = {
        get definition() {
          return inheritedClientTool.definition
        },
        // Nothing is announced once the source is gone: unannounced calls are
        // refused at execution time with the unavailable reason below.
        prepareBatch: (calls) => {
          clientToolSource()?.prepareBatch?.(calls)
        },
        execute: async (args, ctx) => {
          const current = clientToolSource()
          if (!current) {
            throw new Error(tr('bubble.client_tool_unavailable'))
          }
          return current.execute(args, ctx)
        },
      }
      bubbleClientTool = createBubbleClientTool(liveClientSource, bubble)
    }
    const scopedIntercepts = this.toolIntercepts()
    if (bubble.participant_id && !inheritedClientTool) {
      scopedIntercepts['call_client_tool'] = tr('bubble.client_tool_unavailable')
    }
    const nestedTools =
      this.nestedToolsFactory && !bubble.mode && bubble.depth < BUBBLE_MAX_DEPTH
        ? this.nestedToolsFactory(bubble, stm)
        : []
    const replacements: Tool[] = [
      ...createTaskTools(taskStore),
      ...(rebuildFileTools
        ? createFileTools(effectiveWorkspaceRoot ?? process.cwd(), {
            extraRoots: [path.resolve(this.logsDir)],
          })
        : []),
      createPinnedContextTool(stm),
      ...bubbleVisionTools,
      ...nestedTools,
      ...scopedSystemTools,
      ...(this.bubbleCommunicateTool ? [this.bubbleCommunicateTool] : []),
      ...(bubbleClientTool ? [bubbleClientTool] : []),
    ]
    // A full-context bubble keeps the parent's tool schemas byte-identical so
    // its first request reuses the parent's prompt prefix cache. Participant
    // and fresh contexts have no main-line prefix to reuse, so they can hide
    // intercepted tools from the schema and save those tokens.
    const hideIntercepted = bubble.context_mode !== 'full' || bubble.fresh_start
    const scopedTools = this.tools.scoped({
      replacements,
      intercepts: scopedIntercepts,
      // `fresh_start` is honored as well for bubbles created before
      // `context_mode` existed or constructed directly by older callers.
      hideIntercepted,
    })
    // Code-execution and browser-session plugins bind to the bubble's scoped
    // view: their tools replace the inherited ones (same names, same schema
    // slot order) and their bundles die with the scope when the bubble ends.
    // The interpreter is resolved from the main project, even when the job
    // itself runs inside a worktree that has no virtual environment.
    await this.toolScope?.dispose()
    this.toolScope =
      this.toolScopes?.openScope(
        {
          kind: 'bubble',
          scopeId: bubble.id,
          toolObserver: createToolInvocationObserver({
            interactionLog: ilog,
            usageStats: this.usageStats,
            scope: bubble.mode ? `subconscious:${bubble.mode}` : 'bubble',
          }),
          workspaceRoot: effectiveWorkspaceRoot,
          codeHardTimeoutMs: this.codeHardTimeoutMs,
          pythonCwd: inheritedWorkspaceRoot,
          signal: bubble.controller.signal,
        },
        scopedTools,
      ) ?? null

    if (this.waitForPluginSettledFn) {
      await this.waitForPluginSettledFn({ signal: bubble.controller.signal })
    }

    const snapshotBubblePrefix = (inheritParentEpoch: boolean): BubblePrefixSnapshot => {
      if (this.prefixGate) {
        return this.prefixGate.createBubbleSnapshot({
          scopedTools,
          hideIntercepted,
          modelHasVision: this.brain.currentModelHasVision,
          inheritParentEpoch,
        })
      }
      const liveTools = scopedTools.listTools({ modelHasVision: this.brain.currentModelHasVision })
      const toolDefs = scopedTools.definitions({ modelHasVision: this.brain.currentModelHasVision })
      const disabledMessages = new Map<string, () => string>()
      for (const tool of liveTools) {
        if (tool.prefixHooks?.disabledMessage) {
          disabledMessages.set(tool.definition.name, tool.prefixHooks.disabledMessage)
        }
      }
      return {
        systemPrompt: this.systemPrompt,
        toolDefs,
        prefixEpochId: randomUUID(),
        toolsHash: '',
        promptHash: '',
        frozenToolNames: new Set(toolDefs.map((def) => def.name)),
        disabledMessages,
      }
    }

    const canInheritParentEpoch =
      this.inheritParentEpochOption ??
      (bubble.context_mode === 'full' &&
        !bubble.fresh_start &&
        !bubble.stm_compressed &&
        bubble.resume_count === 0 &&
        !bubble.mode)
    let activePrefix = snapshotBubblePrefix(canInheritParentEpoch)
    this.activeSystemPrompt = activePrefix.systemPrompt
    this.activeFrozenToolNames = activePrefix.frozenToolNames
    this.activeDisabledMessages = activePrefix.disabledMessages
    let lastBubbleCompressGen = stm.compressGeneration
    let activeModelKey = `${this.brain.currentProvider}\0${this.brain.currentModel}`

    let cycle = bubble.cycles_used
    while (cycle < maxCycles) {
      // An admin pause parks the bubble here, and again before each tool call.
      bubble.setActivity('idle')
      await this.parkWhilePaused()
      if (bubble.controller.signal.aborted || bubble.isTerminal()) {
        if (this.wallClockTimedOut && !bubble.isTerminal()) {
          await this.autoSummarize(stm, 'wall_clock')
        } else if (bubble.controller.signal.aborted && !bubble.isTerminal()) {
          bubble.status = 'cancelled'
          bubble.error = bubble.error || tr('bubble.cancelled')
          log.info(`Bubble ${bubble.id} cancelled`)
        }
        break
      }

      // The soft input budget is checked before starting another request; the
      // first cycle always runs so a bubble can make progress.
      if (this.maxInputBudgetReached()) {
        await this.autoSummarize(stm, 'max_input_tokens')
        break
      }

      bubble.cycles_used = cycle + 1
      // The bubble's `get_context` reports its own progress, not the main thread's.
      bubbleState.cycle_count = bubble.cycles_used
      const cycleStartedAtMs = this.clock()
      this.waitedMsThisCycle = 0
      this.timeReminderInjectedThisCycle = false
      await this.drainInbox(stm, ilog)
      this.warnIfTimeIsRunningOut(stm, ilog)
      this.warnIfBursting(cycle, maxCycles, stm, ilog)
      stm.reinjectMissingPins()
      if (this.maintainPlaceholdersFn) {
        await this.maintainPlaceholdersFn().catch(() => {})
      }
      if (this.waitForPluginSettledFn) {
        await this.waitForPluginSettledFn({ signal: bubble.controller.signal })
      }

      const currentModelKey = `${this.brain.currentProvider}\0${this.brain.currentModel}`
      if (stm.compressGeneration !== lastBubbleCompressGen || currentModelKey !== activeModelKey) {
        lastBubbleCompressGen = stm.compressGeneration
        activeModelKey = currentModelKey
        activePrefix = snapshotBubblePrefix(false)
        this.activeSystemPrompt = activePrefix.systemPrompt
        this.activeFrozenToolNames = activePrefix.frozenToolNames
        this.activeDisabledMessages = activePrefix.disabledMessages
      }

      const toolDefs = activePrefix.toolDefs
      const brainSnap = this.brain.modelConfigSnapshot()
      const thinkingEffort = brainSnap.thinking_effort
      ilog.logThinkingStart(
        cycle,
        thinkingEffort !== 'none' && thinkingEffort !== null,
        thinkingEffort,
      )

      const startedAt = Date.now()
      bubble.setActivity('thinking')
      const response = await this.brain.think(
        stm.buildContext(),
        activePrefix.systemPrompt,
        bubble.controller.signal,
        toolDefs.length > 0 ? toolDefs : undefined,
        this.usageScope(),
        { prefixEpochId: activePrefix.prefixEpochId },
      )
      const durationMs = Math.max(0, Date.now() - startedAt)
      bubble.recordTokenUsage(response.usage)
      this.lastObservedInputTokens = Number(response.usage['input_tokens'] ?? 0) || 0
      bubbleState.current_provider = response.provider
      bubbleState.current_model = response.model

      ilog.logLlmResponse({
        reasoning_content: response.reasoningContent ?? null,
        content: response.content,
        tool_calls: response.toolCalls,
        stop_reason: response.stopReason,
        model: response.model,
        usage: response.usage,
        provider: response.provider,
        thinking: thinkingEffort !== 'none' && thinkingEffort !== null,
        thinking_effort: thinkingEffort,
        duration_ms: durationMs,
      })

      stm.append({
        role: 'assistant',
        content: response.content,
        reasoning_content: response.reasoningContent,
        stop_reason: response.stopReason,
        source: `${response.provider}/${response.model}`,
        usage: response.usage,
        duration_ms: durationMs,
        ...(response.toolCalls.length > 0
          ? {
              tool_calls: response.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            }
          : {}),
      })

      if (response.toolCalls.length === 0) {
        const nudge = tr('bubble.nudge')
        stm.append({ role: 'user', content: nudge })
        ilog.logMessageIn({ participant_id: 'system', content: nudge, source: 'bubble' })
        this.recordCycleDuration(this.clock() - cycleStartedAtMs)
        await this.maybeCompressStm(stm, ilog)
        this.persistCycleSnapshot()
        cycle += 1
        maxCycles = Math.min(bubble.max_cycles, BubbleMiniLoop.CYCLES_HARD_CAP)
        continue
      }

      const done = await this.executeTools(response.toolCalls, scopedTools, stm, ilog)
      // Waiting for input is not work; it must not stretch the cycle estimate.
      this.recordCycleDuration(this.clock() - cycleStartedAtMs - this.waitedMsThisCycle)
      if (done) {
        this.persistCycleSnapshot()
        break
      }
      // Compression happens after this cycle's tools and before the next
      // request, so the first forked request always keeps the parent prefix.
      await this.maybeCompressStm(stm, ilog)
      this.persistCycleSnapshot()

      cycle += 1
      maxCycles = Math.min(bubble.max_cycles, BubbleMiniLoop.CYCLES_HARD_CAP)
    }

    if (!bubble.isTerminal() && cycle >= maxCycles) {
      // A pause holds the closing summary too; a bubble cancelled meanwhile is left as it is.
      await this.parkWhilePaused()
      if (!bubble.isTerminal()) {
        if (this.wallClockTimedOut) await this.autoSummarize(stm, 'wall_clock')
        else await this.autoSummarize(stm, 'cycle_limit')
      }
    }
  }

  /**
   * Compresses the bubble's own short-term memory once its last provider
   * response crossed the token budget. It runs inside the bubble loop, never
   * notifies the main thread's subconscious, and never touches the parent's
   * memory. A failed summary leaves the memory untouched and backs off, so the
   * bubble can still finish its task.
   */
  private async maybeCompressStm(stm: ShortTermMemory, ilog: InteractionLogger): Promise<void> {
    const bubble = this.bubble
    if (bubble.controller.signal.aborted || bubble.isTerminal()) return
    if (stm.compressionInProgress) return
    if (!stm.compressionBudgetReached(this.lastObservedInputTokens)) return
    if (Date.now() < this.compressRetryAtMs) return

    // A pause parks the bubble before it spends a summary call.
    await this.parkWhilePaused()
    if (bubble.controller.signal.aborted || bubble.isTerminal()) return

    const preview = stm.compressPreview()
    if (preview.length === 0) {
      log.warn(
        `Bubble ${bubble.id} reached its context budget, but no complete message slice is compressible`,
      )
      return
    }

    const usage = createCompressionUsage()
    const startedAt = Date.now()
    bubble.setActivity('summarizing')
    try {
      const compressed = await stm.compressMessages(this.brain, {
        expectedSlice: preview,
        trigger: 'automatic',
        // The bubble's own prompt keeps the summary in its first-person voice.
        agentSystemPrompt: this.activeSystemPrompt,
        usage,
      })
      if (compressed > 0) {
        bubble.stm_compressed = true
        bubble.forked_tree = [...stm.listTreeNodes()]
        // Re-inject the identity pin immediately: the loop may end before its
        // next iteration (timeout or done), and the timeout summary still needs
        // the bubble's identity in its context.
        stm.reinjectMissingPins()
        bubble.compressed_context = [...stm.all()]
        ilog.logMemoryCompression({
          trigger: 'automatic',
          mode: 'incremental',
          storage: stm.treeEnabled ? 'tree' : 'legacy',
          messages_compressed: compressed,
          duration_ms: Math.max(0, Date.now() - startedAt),
          ...compressionUsageFields(usage),
        })
        log.info(`Bubble ${bubble.id} compressed ${compressed} message(s) into its own memory tree`)
      }
    } catch (err) {
      if (bubble.controller.signal.aborted) {
        if (this.wallClockTimedOut) {
          // The hard timeout, not a manual cancellation, aborted this call;
          // the loop settles as `timeout` at its next check.
          return
        }
        // A cancelled bubble leaves normally; the loop would otherwise turn a
        // last-cycle cancellation during compression into a timeout summary.
        bubble.status = 'cancelled'
        bubble.error = bubble.error || tr('bubble.cancelled')
        log.info(`Bubble ${bubble.id} internal compression cancelled`)
        return
      }
      // The original messages are still in `stm`; retry only after a cooldown.
      this.compressRetryAtMs = Date.now() + BUBBLE_COMPRESSION_RETRY_COOLDOWN_MS
      log.warn(
        `Bubble ${bubble.id} internal compression failed; keeping its memory intact: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      bubble.setActivity('idle')
    }
  }

  /**
   * Captures the live context after a cycle and writes it to the bubble's
   * snapshot, so a process restart resumes from the last completed cycle.
   */
  private persistCycleSnapshot(): void {
    this.captureStmState()
    this.store.saveSnapshot(this.bubble)
  }

  /**
   * Saves what a resumed run needs. Without compression the old fork + inner
   * slice still describes the live context; after compression the memory tree
   * and the full surviving primary are saved so a resume neither loses the
   * spine nor replays the already-summarized fork.
   */
  private captureStmState(): void {
    const bubble = this.bubble
    if (!this.stm) return
    const msgs = [...this.stm.all()]
    bubble.pinned_items = this.stm.listPinned().map((p) => ({ ...p }))
    if (bubble.stm_compressed) {
      bubble.compressed_context = msgs
      bubble.forked_tree = [...this.stm.listTreeNodes()]
      bubble.inner_messages = this.innerMessagesAfterCompression(msgs)
    } else {
      bubble.inner_messages = msgs.slice(bubble.forked_context.length + 1)
    }
  }

  /**
   * Bubble-generated messages still in the live primary after a compression.
   * The original identity survives only until the removal reaches it; once it
   * is gone, every remaining primary message is bubble-generated because the
   * fork precedes the identity in insertion order.
   */
  private innerMessagesAfterCompression(msgs: WireMessage[]): WireMessage[] {
    const originalIdentity = msgs.findIndex(
      (m) => m.pin_id === BUBBLE_IDENTITY_PIN_ID && m.role === 'system',
    )
    if (originalIdentity >= 0) return msgs.slice(originalIdentity + 1)
    return msgs.filter((m) => m.pin_id !== BUBBLE_IDENTITY_PIN_ID)
  }

  private async drainInbox(stm: ShortTermMemory, ilog: InteractionLogger): Promise<void> {
    const bubble = this.bubble
    while (bubble.inbox.length > 0) {
      const item = bubble.inbox.shift()!
      if (item.kind === 'inbound_event') {
        await this.handoffNotifier.announceStarted(bubble, bubble.resume_count > 0)
        const evt = item.event
        stm.append({
          role: 'user',
          content: buildContentBlocks([evt], this.channelMeta),
          source: evt.source,
        })
        ilog.logMessageIn({
          participant_id: evt.participant_id,
          content: evt.content,
          source: evt.source,
          attachments: evt.attachments,
          conversation_id: evt.conversation_id,
        })
      } else {
        // Owner or peer: post-spawn messages are ordinary communication. Only
        // the spawn-time goal is pinned (the bubble identity), so everything
        // here ages out with normal compression like any other turn.
        const content = tr('bubble.from_bubble', {
          sender: item.sender_id,
          message: item.message,
        })
        stm.append({ role: 'user', content })
        if (item.attachments && item.attachments.length > 0) {
          stm.append({
            role: 'user',
            content: buildContentBlocks([
              {
                participant_id: item.sender_id,
                content: '',
                source: 'bubble',
                attachments: item.attachments,
              },
            ]),
            source: 'bubble',
          })
        }
        ilog.logMessageIn({
          participant_id: item.sender_id,
          content: item.message,
          source: 'bubble',
          attachments: item.attachments,
        })
      }
    }
  }

  /**
   * Rewrites the identity pin after a budget change: in the pin store, and in
   * the primary message while it is still there, so the model reads the cycle
   * budget it actually has instead of the one the run started with.
   *
   * Only this bubble's own identity message is replaced, with a new object. A
   * nested bubble forks its parent's memory, so the primary also holds the
   * parent's identity message, and every forked message object is shared with
   * the parent's live memory.
   */
  private refreshIdentityPin(stm: ShortTermMemory): void {
    const content = this.buildIdentityContent(this.bubble)
    const previous = this.renderedIdentity
    if (content === previous) return
    stm.pin(BUBBLE_IDENTITY_PIN_ID, tr('bubble.identity_pin_label'), content, {
      systemManaged: true,
    })
    if (previous !== null) {
      const label = tr('bubble.identity_pin_label')
      // The original identity is a system message; a re-injected pin is a user
      // message with the pin label in front of the same text.
      const isOwnIdentity = (message: WireMessage): boolean =>
        message.pin_id === BUBBLE_IDENTITY_PIN_ID &&
        (message.content === previous || message.content === `[${label}]\n${previous}`)
      const messages = stm.all()
      const index = messages.findIndex(isOwnIdentity)
      if (index >= 0) {
        const next = [...messages]
        const original = messages[index]!
        next[index] = {
          ...original,
          content: original.role === 'user' ? `[${label}]\n${content}` : content,
        }
        stm.setMessages(next)
      }
    }
    this.renderedIdentity = content
  }

  /**
   * Reminds the bubble as its wall-clock budget nears the end, once when only
   * the last two cycles are left and once when only the last one is. A raised
   * budget moves the window away again and the reminders may fire anew.
   */
  private warnIfTimeIsRunningOut(stm: ShortTermMemory, ilog: InteractionLogger): void {
    const bubble = this.bubble
    const level = this.wallClockReminderLevel()
    if (level <= bubble.wall_clock_reminders) {
      bubble.wall_clock_reminders = Math.min(bubble.wall_clock_reminders, level)
      return
    }
    const seconds = Math.max(0, Math.round((this.wallClockRemainingMs() ?? 0) / 1000))
    const warning =
      level === 2
        ? tr('bubble.wall_clock_warning_last', { seconds })
        : tr('bubble.wall_clock_warning_soon', { seconds })
    bubble.wall_clock_reminders = level
    this.timeReminderInjectedThisCycle = true
    stm.append({ role: 'user', content: warning })
    ilog.logMessageIn({ participant_id: 'system', content: warning, source: 'bubble' })
  }

  private warnIfBursting(
    cycle: number,
    maxCycles: number,
    stm: ShortTermMemory,
    ilog: InteractionLogger,
  ): void {
    if (cycle !== maxCycles - 1) return
    // One system reminder per cycle; the wall-clock one already said it.
    if (this.timeReminderInjectedThisCycle) return
    const warning = tr('bubble.burst_warning')
    stm.append({ role: 'user', content: warning })
    ilog.logMessageIn({ participant_id: 'system', content: warning, source: 'bubble' })
  }

  /**
   * Parks the bubble in `waiting` without spending a cycle. The call returns
   * only when an inbox item arrives, the wait/wall-clock budget expires, or the
   * bubble is cancelled. A wake restores `running` so the next cycle's
   * `drainInbox` injects the new message.
   */
  private async handleWaitInput(
    args: Record<string, unknown>,
    ilog: InteractionLogger,
  ): Promise<string> {
    const bubble = this.bubble
    const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : ''
    const rawSeconds = Number(args['timeout_seconds'])
    const requestedMs =
      Number.isFinite(rawSeconds) && rawSeconds > 0
        ? Math.min(rawSeconds, BUBBLE_WAIT_INPUT_MAX_SECONDS) * 1000
        : BUBBLE_WAIT_INPUT_DEFAULT_SECONDS * 1000
    // When enough wall-clock budget remains to keep the two-cycle reminder
    // window, cap the wait before the first reminder so the bubble wakes up in
    // time to call `bubble_done`. Otherwise let the wait use `requestedMs` and
    // let the hard wall-clock timer abort it at the exact deadline, avoiding a
    // same-tick race between two timers aimed at the same millisecond.
    const wallRemaining = this.wallClockRemainingMs()
    if (this.wallClockTimedOut || (wallRemaining !== null && wallRemaining <= 0)) {
      if (!this.wallClockTimedOut) this.expireWallClock()
      bubble.error = bubble.error || this.wallClockTimeoutMessage()
      await this.autoSummarize(this.stm, 'wall_clock')
      return tr('bubble.wait_input_wall_clock')
    }
    const reservedMs = BUBBLE_REMINDER_LEVELS[0] * this.estimatedCycleMs()
    const cappedForReminders = wallRemaining !== null && wallRemaining - reservedMs >= 1_000
    const waitTimeoutMs = cappedForReminders
      ? Math.max(1, Math.min(requestedMs, wallRemaining - reservedMs))
      : requestedMs
    const displayTimeoutMs =
      wallRemaining === null ? waitTimeoutMs : Math.max(1, Math.min(waitTimeoutMs, wallRemaining))
    const seconds = Number((displayTimeoutMs / 1000).toFixed(displayTimeoutMs < 1000 ? 2 : 1))

    bubble.status = 'waiting'
    bubble.setActivity('waiting')
    this.store.saveSnapshot(bubble)
    this.store.emitEvent('waiting', bubble, {
      reason,
      timeout_seconds: seconds,
    })
    const startedNotice = tr('bubble.wait_input_started', {
      reason: reason || tr('bubble.wait_input_no_reason'),
      seconds,
    })
    ilog.logMessageIn({ participant_id: 'system', content: startedNotice, source: 'bubble' })
    log.info(`Bubble ${bubble.id} is waiting for input (up to ${seconds}s)`)

    const waitStartedAtMs = this.clock()
    const outcome = await bubble.waitForInbox(waitTimeoutMs, bubble.controller.signal)
    this.waitedMsThisCycle += Math.max(0, this.clock() - waitStartedAtMs)

    const wallExpired =
      this.wallClockTimedOut ||
      (this.wallClockDeadlineMs !== null && this.clock() >= this.wallClockDeadlineMs)
    if (wallExpired) {
      if (!this.wallClockTimedOut) this.expireWallClock()
      bubble.error = bubble.error || this.wallClockTimeoutMessage()
      await this.autoSummarize(this.stm, 'wall_clock')
      return tr('bubble.wait_input_wall_clock')
    }
    if (bubble.isTerminal()) {
      return tr('bubble.wait_input_cancelled')
    }

    bubble.status = 'running'
    bubble.setActivity('idle')
    this.store.saveSnapshot(bubble)
    if (outcome === 'message') {
      this.store.emitEvent('resumed', bubble, { reason: 'input' })
      log.info(`Bubble ${bubble.id} woke from waiting because new input arrived`)
      return tr('bubble.wait_input_woken', {
        reason: reason || tr('bubble.wait_input_no_reason'),
      })
    }
    if (outcome === 'timeout') {
      return tr('bubble.wait_input_timeout', { seconds })
    }
    return tr('bubble.wait_input_cancelled')
  }

  /** Whether one call can share a Promise.all segment with its neighbours. */
  private isConcurrencySafeCall(
    tc: { name: string; arguments: Record<string, unknown> },
    scopedTools: ToolRegistry,
  ): boolean {
    if ('__parse_error__' in tc.arguments) return false
    if (tc.name === 'bubble_done' || tc.name === 'bubble_wait_input') {
      return false
    }
    if (scopedTools.isIntercepted(tc.name)) return false
    return scopedTools.get(tc.name)?.concurrencySafe === true
  }

  /**
   * Runs one inherited tool. A pause and cancellation are checked by the
   * caller before a segment or a serial call starts.
   */
  private async invokeGenericTool(
    tc: { id: string; name: string; arguments: Record<string, unknown> },
    scopedTools: ToolRegistry,
  ): Promise<{ content: string; contentBlocks?: ContentBlock[]; isError: boolean }> {
    const bubble = this.bubble
    if (!scopedTools.has(tc.name) && this.activeFrozenToolNames.has(tc.name)) {
      const customFn = this.activeDisabledMessages.get(tc.name)
      let message: string | null = null
      if (customFn) {
        try {
          const raw = customFn().trim()
          if (raw) message = raw
        } catch {
          // Fall back to standard localized disabled notice.
        }
      }
      return {
        content: message ?? tr('prefix.tool_disabled_error', { name: tc.name }),
        isError: true,
      }
    }
    const res = await scopedTools.invoke(tc.id, tc.name, tc.arguments, {
      signal: bubble.controller.signal,
      owner: bubble.id,
    })
    return {
      content: res.content,
      contentBlocks: res.content_blocks,
      isError: res.is_error,
    }
  }

  /** Logs, folds and appends one tool result, always in the caller's call order. */
  private recordToolResult(
    tc: { id: string; name: string; arguments: Record<string, unknown> },
    result: { content: string; contentBlocks?: ContentBlock[]; isError: boolean },
    stm: ShortTermMemory,
    ilog: InteractionLogger,
  ): void {
    const modelContent = this.foldToolResult(tc.name, tc.id, result.content, result.contentBlocks)
    ilog.logToolResult(tc.id, tc.name, modelContent, result.isError)
    const scopeName = this.usageScope()
    this.usageStats?.recordToolCall({
      toolName: tc.name,
      isError: result.isError,
      scope: scopeName,
    })
    if (tc.name === 'get_skill') {
      const skillName = String(tc.arguments['name'] ?? tc.arguments['skill_name'] ?? '').trim()
      if (skillName) {
        this.usageStats?.recordSkillLoad({
          skillName,
          mode: 'explicit',
          isError: result.isError,
          scope: scopeName,
        })
      }
    }
    stm.append({
      role: 'tool',
      content: result.contentBlocks ?? modelContent,
      tool_call_id: tc.id,
    })
  }

  /** One spare cycle for the first schema rejection, never beyond the hard cap. */
  private ensureSchemaCorrectionCycle(): boolean {
    const bubble = this.bubble
    if (bubble.cycles_used < bubble.max_cycles) return true
    if (bubble.max_cycles >= BubbleMiniLoop.CYCLES_HARD_CAP) return false
    bubble.max_cycles += 1
    return true
  }

  private outputSchemaFailure(resultText: string): string | null {
    const bubble = this.bubble
    if (!bubble.output_schema) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(resultText)
    } catch (err) {
      return tr('bubble.output_schema_parse_error', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
    const errors = validateBubbleJsonSchema(bubble.output_schema, parsed)
    return errors.length > 0 ? describeSchemaErrors(errors) : null
  }

  /**
   * Applies the final `bubble_done`. With an output schema, the first invalid
   * result is returned as an error tool result so the bubble can fix it; a
   * second failure ends as `status='error'` while preserving the last result.
   */
  private applyFinalResult(
    resultText: string,
    artifactsRaw: unknown,
  ): { content: string; isError: boolean } {
    const bubble = this.bubble
    const artifacts = normalizeBubbleArtifacts(artifactsRaw)
    const failure = this.outputSchemaFailure(resultText)
    if (failure !== null) {
      const details = tr('bubble.output_schema_failure_details', {
        errors: failure,
        schema: JSON.stringify(bubble.output_schema, null, 2),
      })
      if (this.outputSchemaCorrectionsLeft > 0 && this.ensureSchemaCorrectionCycle()) {
        this.outputSchemaCorrectionsLeft -= 1
        return {
          content: tr('bubble.output_schema_retry', {
            attempt: 1,
            max_attempts: 2,
            details,
          }),
          isError: true,
        }
      }
      bubble.result = resultText
      bubble.artifacts = artifacts
      bubble.status = 'error'
      bubble.error =
        this.outputSchemaCorrectionsLeft > 0
          ? tr('bubble.output_schema_no_retry_cycle', { details })
          : tr('bubble.output_schema_failed', { details })
      return { content: bubble.error, isError: true }
    }
    bubble.result = resultText
    bubble.artifacts = artifacts
    bubble.status = 'done'
    return { content: tr('bubble.completed', { id: bubble.id }), isError: false }
  }

  private async executeTools(
    toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
    scopedTools: ToolRegistry,
    stm: ShortTermMemory,
    ilog: InteractionLogger,
  ): Promise<boolean> {
    const bubble = this.bubble
    scopedTools.prepareBatch(toolCalls.map((tc) => ({ name: tc.name, arguments: tc.arguments })))
    let index = 0
    while (index < toolCalls.length) {
      // A cancellation or wall-clock expiry that landed during the previous
      // tool must not let a later call in the same batch run.
      if (bubble.controller.signal.aborted || bubble.isTerminal()) {
        if (this.wallClockTimedOut && !bubble.isTerminal()) {
          await this.autoSummarize(this.stm, 'wall_clock')
        }
        break
      }

      // Collect one maximal run of safe calls. A single safe call is left to
      // the serial path so it keeps the same pause/logging behavior.
      let safeEnd = index
      while (
        safeEnd < toolCalls.length &&
        this.isConcurrencySafeCall(toolCalls[safeEnd]!, scopedTools)
      ) {
        safeEnd += 1
      }
      if (safeEnd - index >= 2) {
        const segment = toolCalls.slice(index, safeEnd)
        await this.parkWhilePaused()
        if (bubble.controller.signal.aborted || bubble.isTerminal()) {
          if (this.wallClockTimedOut && !bubble.isTerminal()) {
            await this.autoSummarize(this.stm, 'wall_clock')
          }
          break
        }
        bubble.setActivity(`tool:${segment[0]!.name}`)
        for (const tc of segment) {
          ilog.logToolCall(tc.id, tc.name, tc.arguments, scopedTools.activityKindFor(tc.name))
        }
        // The calls genuinely overlap; each result is collected by position.
        const results = await Promise.all(
          segment.map((tc) => this.invokeGenericTool(tc, scopedTools)),
        )
        for (let offset = 0; offset < segment.length; offset += 1) {
          this.recordToolResult(segment[offset]!, results[offset]!, stm, ilog)
        }
        index = safeEnd
        if (bubble.isTerminal()) break
        continue
      }

      const tc = toolCalls[index]!
      bubble.setActivity(`tool:${tc.name}`)
      ilog.logToolCall(tc.id, tc.name, tc.arguments, scopedTools.activityKindFor(tc.name))
      let content: string
      let contentBlocks: ContentBlock[] | undefined
      let isError = false

      if ('__parse_error__' in tc.arguments) {
        content = tr('loop.tool_parse_error', {
          error: String(tc.arguments['__parse_error__']),
        })
        isError = true
      } else if (tc.name === 'bubble_done') {
        const resultText =
          typeof tc.arguments['result'] === 'string'
            ? tc.arguments['result']
            : String(tc.arguments['result'] ?? '')
        if (tc.arguments['checkpoint']) {
          bubble.partial_results.push(resultText)
          bubble.checkpoint_count += 1
          this.store.emitEvent('checkpoint', bubble, {
            checkpoint_count: bubble.checkpoint_count,
          })
          const checkpointMsg = tr('bubble.checkpoint_message', {
            id: bubble.id,
            count: bubble.checkpoint_count,
            result: resultText,
          })
          this.sendToOwner(checkpointMsg, null)
          const ext = this.extendCycleBudgetForCheckpoint()
          // The identity names the cycle budget, which a checkpoint just raised.
          this.refreshIdentityPin(stm)
          content =
            ext > 0
              ? tr('bubble.checkpoint_extended', {
                  count: bubble.checkpoint_count,
                  extension: ext,
                })
              : tr('bubble.checkpoint_sent', { count: bubble.checkpoint_count })
        } else {
          const final = this.applyFinalResult(resultText, tc.arguments['artifacts'])
          content = final.content
          isError = final.isError
          // A failed schema check may have granted one correction cycle.
          this.refreshIdentityPin(stm)
        }
      } else if (tc.name === 'bubble_wait_input') {
        content = await this.handleWaitInput(tc.arguments, ilog)
      } else {
        // A pause holds the rest of the batch here. So does a cancellation, which
        // must not let a tool run once the bubble is cancelled.
        await this.parkWhilePaused()
        if (bubble.controller.signal.aborted) break
        // The call names the bubble as its owner, so an inherited tool that
        // reports through the inbox or holds live handles keeps it apart from
        // the main thread and from other bubbles.
        const result = await this.invokeGenericTool(tc, scopedTools)
        content = result.content
        contentBlocks = result.contentBlocks
        isError = result.isError
      }

      this.recordToolResult(tc, { content, contentBlocks, isError }, stm, ilog)
      index += 1
      if (bubble.isTerminal()) break
    }
    bubble.setActivity('idle')
    return bubble.isTerminal()
  }

  /**
   * Keeps one oversized tool result out of the bubble context. The complete
   * text goes to `<logsDir>/bubbles/tool-results/<bubble>/<call>.txt` and the
   * tool message becomes a localized preview with a `read_file` pointer.
   * `read_file` itself is never folded, so a model cannot fold a folded result
   * again; the bubble control tools are never folded because they carry the
   * bubble's own report.
   */
  private foldToolResult(
    toolName: string,
    callId: string,
    content: string,
    contentBlocks: ContentBlock[] | undefined,
  ): string {
    if (this.toolResultFoldChars <= 0) return content
    if (contentBlocks && contentBlocks.length > 0) return content
    if (BUBBLE_TOOL_RESULT_FOLD_SKIP.has(toolName)) return content
    if (content.length <= this.toolResultFoldChars) return content

    const filePath = path.resolve(
      this.logsDir,
      'bubbles',
      'tool-results',
      this.bubble.id,
      `${safeToolResultName(callId)}.txt`,
    )
    try {
      writeFileAtomic(filePath, content)
    } catch (err) {
      log.warn(`Bubble ${this.bubble.id} failed to fold the ${toolName} output:`, err)
      return content
    }
    const previewChars = Math.max(
      0,
      Math.min(BUBBLE_TOOL_RESULT_FOLD_PREVIEW_CHARS, this.toolResultFoldChars),
    )
    return tr('bubble.tool_result_folded', {
      tool: toolName,
      chars: content.length,
      path: filePath,
      preview: content.slice(0, previewChars),
    })
  }

  private extendCycleBudgetForCheckpoint(): number {
    const bubble = this.bubble
    const remaining = BubbleMiniLoop.CYCLES_HARD_CAP - bubble.max_cycles
    if (remaining <= 0) return 0
    const extension = Math.min(bubble.initial_max_cycles, remaining)
    bubble.max_cycles += extension
    return extension
  }

  protected async cleanupScope(): Promise<void> {
    // A bubble owns its descendants: none may outlive the parent's loop.
    this.cancelActiveDescendants()
    // Releasing the bubble's tool scope kills its code jobs and closes the
    // browser sessions it opened, exactly once, via the plugin bindings.
    await this.toolScope?.dispose()
    this.toolScope = null
    this.unsubscribeUsage?.()
    this.unsubscribeUsage = null
    this.finalizeWorkspace()
    // Persist the diff summary and any cleanup outcome with the terminal state.
    this.store.saveSnapshot(this.bubble)
  }

  /** Cancels every still-active descendant, so no background child is orphaned. */
  private cancelActiveDescendants(): void {
    const bubble = this.bubble
    for (const candidate of this.store.listActive()) {
      if (
        candidate.id !== bubble.id &&
        !candidate.isTerminal() &&
        this.store.isDescendantOf(candidate.id, bubble.id)
      ) {
        this.store.cancel(candidate.id)
      }
    }
  }

  /** Captures the workspace diff and releases an empty or cancelled workspace. */
  private finalizeWorkspace(): void {
    const bubble = this.bubble
    if (bubble.workspace_mode === 'shared') return
    const result = finalizeBubbleWorkspace({
      bubbleId: bubble.id,
      mode: bubble.workspace_mode,
      path: bubble.workspace_path,
      branch: bubble.workspace_branch,
      base: bubble.workspace_base,
      repo: bubble.workspace_repo,
      cancelled: bubble.status === 'cancelled',
      preserve: bubble.preserve_workspace || bubble.status === 'promoted',
      logsDir: this.logsDir,
    })
    bubble.workspace_diff_stat = result.diffStat
    if (result.removed) {
      log.info(
        `Bubble ${bubble.id} ${bubble.workspace_mode} workspace removed (${bubble.workspace_path})`,
      )
    } else if (result.hasChanges) {
      log.info(
        `Bubble ${bubble.id} kept its ${bubble.workspace_mode} workspace for review (${bubble.workspace_path})`,
      )
    }
  }

  /**
   * Delivers a report to whoever owns this bubble: the parent bubble while it
   * is still active, otherwise the runtime's own inbox. The sender address is
   * `bubble:<id>`, which the recipient copies into `communicate` to answer.
   */
  private sendToOwner(messageText: string, conversationId: string | null): string {
    const bubble = this.bubble
    const sender = bubbleParticipantId(bubble.id)
    const parent = this.activeParentBubble()
    if (parent) {
      parent.enqueueInbox({
        kind: 'bubble_message',
        sender_id: sender,
        message: messageText,
        conversation_id: conversationId,
      })
      return tr('bubble.sent_parent', { id: parent.id })
    }
    this.inboxWatcher.push({
      participant_id: sender,
      content: messageText,
      source: 'bubble',
      ...(conversationId ? { conversation_id: conversationId } : {}),
    })
    return tr('bubble.sent_main', { owner: this.ownerAddress })
  }

  /** Delivers an instruction from this bubble to one of its descendants. */
  private sendToDescendant(bubbleId: string, messageText: string): string {
    const bubble = this.bubble
    const target = bubbleParticipantId(bubbleId)
    const targetBubble = this.store.get(bubbleId)
    if (!targetBubble) {
      throw new Error(tr('tool_result.bubble.missing', { id: target }))
    }
    if (targetBubble.isTerminal()) {
      throw new Error(
        tr('tool_result.bubble.terminal', { id: target, status: targetBubble.status }),
      )
    }
    // What a parent tells its own child is a standing instruction.
    targetBubble.enqueueInbox({
      kind: 'bubble_message',
      sender_id: bubbleParticipantId(bubble.id),
      message: messageText,
      owner: true,
    })
    return tr('bubble.sent_bubble', { target })
  }

  /** Whether `bubbleId` names a bubble below this one in the tree. */
  private isOwnDescendant(bubbleId: string): boolean {
    return bubbleId !== this.bubble.id && this.store.isDescendantOf(bubbleId, this.bubble.id)
  }

  /**
   * The parent that should receive this bubble's report, or `null` for a
   * top-level bubble (or one whose parent already ended).
   */
  private activeParentBubble(): Bubble | null {
    const parentId = this.bubble.parent_id
    if (!parentId) return null
    const parent = this.store.get(parentId)
    return parent && !parent.isTerminal() ? parent : null
  }

  /** Messages that describe the bubble's own work, for a closing summary. */
  private summaryMessages(stm: ShortTermMemory): WireMessage[] {
    const bubble = this.bubble
    // Before compression only the bubble's own messages matter. Afterwards the
    // fork may be partly gone and the tree spine carries the rest, so summarize
    // the effective context the model actually saw.
    return bubble.stm_compressed
      ? stm.buildContext()
      : stm.all().slice(bubble.forked_context.length + 1)
  }

  /** An independent short-lived signal, so an aborted run signal cannot cut off a rescue. */
  private createSummarySignal(timeoutMs: number): {
    signal: AbortSignal
    dispose: () => void
  } {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      try {
        controller.abort(new Error('summary timeout'))
      } catch {
        // already aborted
      }
    }, timeoutMs)
    timer.unref?.()
    return {
      signal: controller.signal,
      dispose: () => clearTimeout(timer),
    }
  }

  private parseSummary(summary: string): string {
    try {
      const parsed = JSON.parse(summary) as Record<string, unknown>
      return typeof parsed['summary'] === 'string' ? parsed['summary'] : summary
    } catch {
      return summary
    }
  }

  /** Localized note that names the budget which ended the run. */
  private timeoutReasonNote(
    reason: BubbleStopReason,
    inputAtStop = this.bubble.token_usage.input_tokens,
  ): string {
    const bubble = this.bubble
    if (reason === 'wall_clock') {
      return tr('bubble.summary_reason_wall_clock', {
        seconds: bubble.timeout_seconds ?? 0,
      })
    }
    if (reason === 'max_input_tokens') {
      return tr('bubble.summary_reason_max_input_tokens', {
        input: inputAtStop,
        max: bubble.max_input_tokens ?? 0,
      })
    }
    return ''
  }

  private async autoSummarize(
    stm: ShortTermMemory | null,
    reason: BubbleStopReason = 'cycle_limit',
  ): Promise<void> {
    const bubble = this.bubble
    bubble.status = 'timeout'
    bubble.stop_reason = reason
    bubble.setActivity('summarizing')
    // Capture the usage that triggered the budget before the summary call adds
    // its own tokens, so the note names the effective stop point.
    const reasonNote = this.timeoutReasonNote(reason)

    if (stm) {
      const innerMsgs = this.summaryMessages(stm)
      const { signal, dispose } = this.createSummarySignal(30_000)
      try {
        const summary = await this.brain.summarize(innerMsgs, {
          contextHint: tr('bubble.summary_hint', { goal: bubble.goal }),
          // The run's own controller may already be aborted (wall-clock
          // timeout); the summary gets a fresh signal with its own limit.
          signal,
        })
        bubble.result = this.parseSummary(summary)
      } catch (err) {
        bubble.result = tr('bubble.summary_failed', {
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        dispose()
      }
    } else {
      bubble.result = tr('bubble.summary_failed', {
        error: tr('bubble.summary_context_missing'),
      })
    }

    if (reasonNote) {
      bubble.result = bubble.result ? `${reasonNote}\n\n${bubble.result}` : reasonNote
    }
    bubble.setActivity('idle')
    const detail =
      reason === 'wall_clock'
        ? `wall-clock timeout (${bubble.timeout_seconds ?? 0}s)`
        : reason === 'max_input_tokens'
          ? `input-token budget (${bubble.token_usage.input_tokens}/${bubble.max_input_tokens ?? 0})`
          : `${bubble.max_cycles} cycles`
    log.info(`Bubble ${bubble.id} timed out after ${detail}`)
  }

  /**
   * Best-effort partial rescue after a non-cancellation error. The original
   * `bubble.error` is never changed; an existing result is never overwritten.
   * If the rescue summary fails too, committed `partial_results` are joined as
   * the last resort so a later resume still has something to work from.
   */
  private async rescueAfterError(): Promise<void> {
    const bubble = this.bubble
    if (bubble.result) return
    const stm = this.stm
    if (!stm || bubble.cycles_used <= 0) {
      this.fallbackToPartialResults()
      return
    }
    const innerMsgs = this.summaryMessages(stm)
    if (innerMsgs.length === 0) {
      this.fallbackToPartialResults()
      return
    }

    bubble.setActivity('summarizing')
    const { signal, dispose } = this.createSummarySignal(15_000)
    try {
      const summary = await this.brain.summarize(innerMsgs, {
        contextHint: tr('bubble.summary_hint', { goal: bubble.goal }),
        signal,
      })
      bubble.result = this.parseSummary(summary)
      log.info(`Bubble ${bubble.id} rescued partial progress as a result after an error`)
    } catch (err) {
      log.warn(
        `Bubble ${bubble.id} rescue summary failed; falling back to partial results: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      this.fallbackToPartialResults()
    } finally {
      dispose()
      bubble.setActivity('idle')
    }
  }

  private fallbackToPartialResults(): void {
    const bubble = this.bubble
    if (bubble.result || bubble.partial_results.length === 0) return
    bubble.result = bubble.partial_results.join('\n\n')
    log.info(
      `Bubble ${bubble.id} rescued ${bubble.partial_results.length} partial result(s) after an error`,
    )
  }

  private async persistLog(): Promise<void> {
    if (!this.ilog || !this.logPath) return
    const bubble = this.bubble
    try {
      this.ilog.writeMeta({
        id: bubble.id,
        goal: bubble.goal,
        provider: bubble.provider,
        model: bubble.model,
        status: bubble.status,
        promoted_sprite_id: bubble.promoted_sprite_id,
        cycles_used: bubble.cycles_used,
        max_cycles: bubble.max_cycles,
        elapsed_seconds: bubble.elapsedSeconds(),
        error: bubble.error,
        participant_id: bubble.participant_id,
        conversation_id: bubble.conversation_id,
        handoff_transparency: bubble.handoff_transparency,
        palaces: bubble.palaces,
        palace_tags: bubble.palace_tags,
        resume_count: bubble.resume_count,
        last_resumed_at: bubble.last_resumed_at ? bubble.last_resumed_at.toISOString() : null,
        fresh_start: bubble.fresh_start,
        context_mode: bubble.context_mode,
        context_files: [...bubble.context_files],
        output_schema: bubble.output_schema ? { ...bubble.output_schema } : null,
        artifacts: normalizeBubbleArtifacts(bubble.artifacts),
        parent_id: bubble.parent_id,
        root_id: bubble.root_id,
        depth: bubble.depth,
        workspace_mode: bubble.workspace_mode,
        workspace_path: bubble.workspace_path,
        workspace_branch: bubble.workspace_branch,
        workspace_diff_stat: bubble.workspace_diff_stat,
        token_usage: { ...bubble.token_usage },
        activity: bubble.activity,
        last_activity: bubble.last_activity,
        result: bubble.result,
      })
    } catch (err) {
      log.warn(`Failed to persist bubble log for ${bubble.id}:`, err)
      return
    }
    try {
      if (!bubble.finished_at) bubble.finished_at = new Date()
      const record = buildCompletedBubbleSummary(bubble, this.logPath)
      upsertCompletedBubbleIndex(this.logsDir, record)
    } catch (err) {
      // ignore index write failure
      log.warn(`Failed to update Bubble log index for ${bubble.id}:`, err)
    }
  }

  private async writeBackToPalaces(): Promise<void> {
    const bubble = this.bubble
    if (
      (bubble.status !== 'done' && bubble.status !== 'promoted') ||
      bubble.palace_tags.length === 0 ||
      !bubble.result.trim() ||
      !this.memory
    ) {
      return
    }
    try {
      await this.memory.write(bubble.result, {
        category: 'experience',
        tags: [...bubble.palace_tags],
      })
      log.debug(`Bubble ${bubble.id} result written back to palace tags`, {
        palace_tags: bubble.palace_tags,
      })
    } catch (err) {
      // non-fatal palace write-back
      log.warn(`Bubble ${bubble.id} palace write-back failed:`, err)
    }
  }

  protected async autoMerge(): Promise<void> {
    const bubble = this.bubble
    if (bubble.status === 'promoted' || bubble.suppress_auto_merge) {
      // The promotion tool already confirmed the new sprite to the main line;
      // a cancellation-style merge would contradict it. Descendant messages
      // still need to be drained before the bubble leaves `active`. Leftover
      // participant messages go back through the inbox, where a conversation
      // handed to the sprite is claimed by it rather than by the main line.
      while (bubble.inbox.length > 0) {
        const item = bubble.inbox.shift()!
        if (item.kind === 'inbound_event') {
          this.inboxWatcher.push(item.event)
        }
      }
      // The result the bubble had reached is worth as much to its palaces as
      // a finished one's.
      await this.writeBackToPalaces()
      // A participant that was told the bubble took over hears how that ended,
      // unless its conversation moved on to the sprite.
      if (!bubble.participant_transferred) await this.handoffNotifier.announceFinished(bubble)
      this.store.markDone(bubble)
      return
    }
    await this.writeBackToPalaces()
    await this.handoffNotifier.announceFinished(bubble)
    let mergeMsg = buildMergeMessage(bubble)
    if (bubble.status === 'timeout' && this.store.timeoutResumeSeconds > 0) {
      mergeMsg += `\n\n${tr('bubble.resume_hint', { id: bubble.id })}`
    }
    const parent = this.activeParentBubble()
    if (parent) {
      // A nested bubble reports to the parent that spawned it. The main line
      // hears about the tree only through that parent's own merge.
      parent.enqueueInbox({
        kind: 'bubble_message',
        sender_id: bubbleParticipantId(bubble.id),
        message: mergeMsg,
      })
    } else {
      this.inboxWatcher.push({
        participant_id: bubbleParticipantId(bubble.id),
        content: mergeMsg,
        source: 'bubble',
      })
    }
    while (bubble.inbox.length > 0) {
      const item = bubble.inbox.shift()!
      if (item.kind === 'inbound_event') {
        const evt: IncomingEvent = item.event
        if (parent) {
          parent.enqueueInbox({ kind: 'inbound_event', event: evt })
        } else {
          this.inboxWatcher.push(evt)
        }
      }
    }
    this.store.markDone(bubble)
  }
}
