import { getLogger } from './logger.js'
import path from 'node:path'
import type { ContentBlock, MemoryRecord, PrefixEpochSnapshot } from '@coworker/contracts'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import type { GraphEdge, MemoryAccess } from '@coworker/memory'
import { tr } from '@coworker/i18n'
import {
  ModelCallInterruptedError,
  ModelCallSuspendedError,
  type Brain,
  type LLMResponse,
  type LlmUsageEvent,
} from './brain.js'
import {
  classifyCycleError,
  type ClassifiedCycleError,
  type CycleErrorCategory,
} from './runtime/errors.js'
import {
  ConcurrencyHintTracker,
  type ConcurrencyHintTrackerOptions,
} from './runtime/concurrencyHint.js'
import { ContextBudgetMonitor } from './context/contextBudget.js'
import { InboxWatcher, type InboxWatcherOptions } from './runtime/inboxWatcher.js'
import { atomicWriteJsonSync } from './runtime/jsonPersistence.js'
import { buildContentBlocks, type IncomingEvent } from './context/incomingContent.js'
import type { PersonStore } from './context/persona.js'
import type { InteractionLogger, InteractionLogStore } from './context/interactionLog.js'
import {
  ShortTermMemory,
  compressionUsageFields,
  createCompressionUsage,
} from './context/shortTerm.js'
import { createBubbleMessageRouter, type Bubble } from './bubble/bubble.js'
import type { InboundInterceptor } from './runtime/inboxWatcher.js'
import type { BubbleManager } from './subconscious/subconscious.js'
import type { SubconsciousScheduler } from './subconscious/subconsciousScheduler.js'
import { TICK_TAG, type SystemPromptBuilder } from './context/systemPrompt.js'
import { PrefixSession, type PreparedTurnPrefix } from './context/prefixSession.js'
import type { TaskChangeEvent, TaskRecord, TaskStore } from './runtime/taskStore.js'
import type { AlarmStore } from './tools/alarmTools.js'
import { RestartRequestedError, ToolRegistry, type ToolDefinition } from './tools/registry.js'
import { TriggerEngine } from './triggers/engine.js'
import { CommandProbeTriggerSource } from './triggers/commandProbeSource.js'
import { HttpPollTriggerSource } from './triggers/httpPollSource.js'
import { WebhookTriggerSource } from './triggers/webhookSource.js'
import { TimeTriggerSource } from './triggers/timeSource.js'
import { CronTriggerSource } from './triggers/cronSource.js'
import { MessageTriggerSource } from './triggers/messageSource.js'
import { NoReplyTriggerSource } from './triggers/noReplySource.js'
import { IdleTriggerSource } from './triggers/idleSource.js'
import { LifecycleTriggerSource } from './triggers/lifecycleSource.js'
import { FileWatchTriggerSource } from './triggers/fileWatchSource.js'
import type { TriggerDeliveryPayload, TriggerRuntimeConfig } from './triggers/types.js'
import type { CodeJobEventSource } from './triggers/codeJobEvents.js'
import type { UsageStatsStore } from './runtime/usageStats.js'
import type {
  SleepExitOutcome,
  SleepState,
  SleepTransitionEvent,
  SleepTransitionSource,
} from './attention/types.js'

const log = getLogger('core.agent')
/** The memory-tree work this module starts on behalf of `memory/short_term.py`. */
const memoryLog = log.child('memory')

const MAX_CONTEXT_ERRORS = 5
const MAX_OVERFLOW_COMPRESSION_ATTEMPTS = 2
const MAX_CONSECUTIVE_NO_TOOL_RESPONSES = 5
/** Wait after the context was reset for consecutive errors, to let the API cool down. */
const RECOVERY_COOLDOWN_SECONDS = 30
/** Upper bound of the exponential wait between transient failed cycles (2, 4, 8, 16, 32, 60s). */
const MAX_TRANSIENT_BACKOFF_SECONDS = 60
/** Upper bound of the long-probe backoff for auth/quota/config errors (15, 30, 60, 120, 300s). */
const MAX_CONFIG_BACKOFF_SECONDS = 300
/** Upper bound of exponential backoff for invalid_request / unknown errors before reset. */
const MAX_CONTEXT_ERROR_BACKOFF_SECONDS = 60
/** Minimum interval between repeated user-facing error notices of the same category per sender. */
const USER_ERROR_NOTICE_COOLDOWN_MS = 5 * 60_000
const COMPRESSION_RETRY_COOLDOWN_MS = 60_000
const TASK_BOARD_PIN_ID = 'task_board'
const TASK_BOARD_MAX_TASKS = 20
const DEFAULT_TASK_REMINDER_SECONDS = 300
/** Pin ID a previous version kept for the desktop registry. */
export const LEGACY_STARTUP_PIN_ID = 'codex_registry'

const INTERNAL_EVENT_SOURCES = new Set([
  'system',
  'alarm',
  'tick',
  'attention_digest',
  'attention_feedback',
  'attention_tray',
  'task_reminder',
  'progress_reminder',
  'progress_expired',
  'channel_upload',
  'code_job',
  'bubble',
  'sprite',
  'system_error',
  'system_recovery',
  'skill_warning',
  'model_switch',
  'auto_recall',
  'concurrency_hint',
  'sleep_interrupt',
  'capability_change',
])

function isExternalUserParticipant(participantId: string, source?: string): boolean {
  const pid = participantId.trim()
  if (!pid) return false
  if (source && INTERNAL_EVENT_SOURCES.has(source)) return false
  if (
    pid === 'system' ||
    pid === 'alarm' ||
    pid === 'main' ||
    pid.startsWith('attention:') ||
    pid.startsWith('bubble:') ||
    pid.startsWith('sprite:')
  ) {
    return false
  }
  return true
}

export type ErrorRecoveryAction = 'retrying' | 'long_backoff' | 'compressing' | 'context_reset'

export interface AgentRuntimeErrorState {
  category: CycleErrorCategory
  message: string
  provider: string | null
  model: string | null
  status_code: number | null
  consecutive_count: number
  first_occurred_at: string
  last_occurred_at: string
  next_retry_at: string | null
  backoff_seconds: number
  recovery_action: ErrorRecoveryAction
}

export interface UserErrorNotice {
  participant_id: string
  conversation_id: string | null
  category: CycleErrorCategory
  message: string
  context_reset: boolean
}

interface PendingReplyParticipant {
  participant_id: string
  conversation_id: string | null
  source: string
  lastNotifiedCategory: CycleErrorCategory | null
  lastNotifiedReset: boolean
  lastNotifiedAtMs: number
}

export interface AgentState {
  is_running: boolean
  is_sleeping: boolean
  sleep_state?: SleepState | null
  paused: boolean
  passive_mode: boolean
  tick: boolean
  idle_sleep_seconds: number
  current_provider: string
  current_model: string
  cycle_count: number
  setup_mode: boolean
  restart_requested: boolean
  error_state?: AgentRuntimeErrorState | null
}

export interface QueuedInboundMessage {
  sender_id: string
  content: string
  conversation_id: string | null
  source: string
  received_at: string
  attachments?: IncomingEvent['attachments']
  raw?: Record<string, unknown>
}

export interface AgentRuntimeOptions {
  brain: Brain
  memory: MemoryAccess
  tools?: ToolRegistry
  systemPromptBuilder?: SystemPromptBuilder
  shortTermDbPath?: string
  shortTermMaxTokens?: number
  compressRatio?: number
  treeEnabled?: boolean
  treeSpineCapFraction?: number
  /** `MEMORY__TREE_MERGE_REACH_DEPTH` */
  treeMergeReachDepth?: number
  /** `MEMORY__SUMMARY_BUDGET_RETRIES` */
  summaryBudgetRetries?: number
  /** `MEMORY__SUMMARY_BUDGET_TOLERANCE` */
  summaryBudgetTolerance?: number
  /** Raw interaction logs; lets the restored memory tree repair legacy nodes. */
  logStore?: InteractionLogStore
  identityName?: string
  setupMode?: boolean
  /**
   * Replacement ID for a model the snapshot still names under a provider
   * that no longer serves it (`migrate_provider_model_reference`). Applied
   * to the model restored from the snapshot and to the primary a fallback
   * moved away from.
   */
  migrateModelReference?: (providerName: string, modelId: string) => string
  maxToolRounds?: number
  inboxBatchMax?: number
  /** Polls a drop directory for messages and files (`data/inbox`). */
  inbox?: InboxWatcherOptions
  /** Cycles between two task reminders (Python default: 10). */
  taskReminderIntervalCycles?: number
  /** Seconds between two task reminders, and between two sleep-interrupt checks (Python default: 300). */
  taskReminderSeconds?: number
  idleSleepSeconds?: number
  passiveMode?: boolean
  paused?: boolean
  tick?: boolean
  autoRecallEnabled?: boolean
  autoRecallLimit?: number
  autoRecallRelevanceThreshold?: number
  enforceToolRequired?: boolean
  alarms?: AlarmStore
  tasks?: TaskStore
  persons?: PersonStore
  /**
   * Live channel metadata (implemented by the `ChannelRegistry` and injected by
   * the server assembly) used to localize external channel source labels.
   * Bare runtimes fall back to generic source-id inference.
   */
  channelMeta?: ChannelMetadataQuery
  usageStats?: UsageStatsStore
  bubbles?: BubbleManager
  subconscious?: SubconsciousScheduler
  interactionLog?: InteractionLogger
  /** Root used to resolve relative paths and start tools; defaults to the process cwd. */
  workspaceRoot?: string
  /** Treat workspaceRoot as an advisory base for file tools and file triggers. */
  allowOutsideWorkspace?: boolean
  /**
   * Source of finished code jobs feeding `code_job_done` lifecycle triggers.
   * The code-execution plugin publishes the jobs of this runtime's tool scope
   * here; the runtime never sees the concrete runner.
   */
  codeJobs?: CodeJobEventSource | null
  /** Additional paths this runtime's file watcher must not observe. */
  blockedPaths?: readonly string[]
  /** Runtime data directory, used to recognize self-triggering files. */
  dataDir?: string
  /** Runtime log directories, which must never be watched. */
  logsDirs?: readonly string[]
  /** Overrides for `TRIGGER__*` guardrails (tests and embedded runtimes). */
  triggerConfig?: Partial<TriggerRuntimeConfig>
  concurrencyHint?: ConcurrencyHintTrackerOptions
  backupDir?: string
  subconsciousIntervalCycles?: number
  contextBudgetWarnThreshold?: number
  startupEnvironment?: string
  /** What changed in the runtime environment since the previous run (`env_snapshot.json`). */
  startupEnvironmentDiff?: string | null
  /** How the runtime language changed since the previous run. */
  startupLocaleDiff?: string | null
  /**
   * `bootstrap` is the first start after first-run setup: the supervisor may
   * have asked for a restart, but the pre-setup snapshot was discarded, so it
   * is a clean start and the admin console shows its first-run hints.
   */
  startupReason?: 'start' | 'restart' | 'bootstrap'
  onRestartRequested?: () => void
  onUserErrorNotice?: (notice: UserErrorNotice) => Promise<void> | void
  /** Optional bounded barrier awaiting in-flight plugin host mutations before turn prefix prep. */
  waitForPluginSettled?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
  /** Optional label included in PrefixSession structured hash logs (e.g. `'main'` or `'sprite:id'`). */
  prefixScopeLabel?: string
}

export class AgentRuntime {
  readonly brain: Brain
  readonly memory: MemoryAccess
  readonly tools: ToolRegistry
  readonly systemPromptBuilder: SystemPromptBuilder | null
  readonly prefixSession: PrefixSession | null
  readonly shortTerm: ShortTermMemory
  readonly inboxWatcher: InboxWatcher
  readonly identity: { name: string }
  readonly state: AgentState
  readonly alarms: AlarmStore | null
  /** Unified trigger engine around `alarms`; null when the runtime has no alarm store. */
  readonly triggerEngine: TriggerEngine | null
  /** Observes startup, tasks, bubble terminals, and code jobs. */
  readonly lifecycleSource: LifecycleTriggerSource | null
  /** Watches workspace files inside `workspaceRoot`. */
  readonly fileWatchSource: FileWatchTriggerSource | null
  /** Receives authenticated external webhook callbacks. */
  readonly webhookTriggerSource: WebhookTriggerSource | null
  /** Polls HTTP endpoints on their interval schedule. */
  readonly httpPollSource: HttpPollTriggerSource | null
  /** Runs command probes on their interval schedule. */
  readonly commandProbeSource: CommandProbeTriggerSource | null
  /** Root passed to file triggers and to tools that need a workspace. */
  readonly workspaceRoot: string
  /** Finished-job source of this runtime's tool scope, when one was supplied. */
  readonly codeJobs: CodeJobEventSource | null
  readonly tasks: TaskStore | null
  readonly persons: PersonStore | null
  readonly usageStats: UsageStatsStore | null
  readonly bubbles: BubbleManager | null
  private _subconscious: SubconsciousScheduler | null
  /** Claims the messages of conversations handed to sprites; see `setSpriteInboundRouter`. */
  private spriteInboundRouter: InboundInterceptor | null = null
  readonly interactionLog: InteractionLogger | null
  readonly concurrencyHints: ConcurrencyHintTracker
  readonly contextBudget: ContextBudgetMonitor | null

  private readonly maxToolRounds: number
  private inboxBatchMax: number
  private autoRecallEnabled: boolean
  private autoRecallLimit: number
  private autoRecallRelevanceThreshold: number
  private readonly enforceToolRequiredOption: boolean | undefined
  private readonly backupDir: string | null
  private readonly subconsciousIntervalCycles: number

  private lastCompressGeneration = 0
  private transientErrors = 0
  private configErrors = 0
  private contextErrors = 0
  private overflowRecoveryAttempts = 0
  private consecutiveNoToolResponses = 0
  /** One-shot `<heartbeat>` a manual resume adds to its next round. */
  private manualTickPending = false
  private serializeChain: Promise<unknown> = Promise.resolve()
  private loopAbort: AbortController | null = null
  private loopPromise: Promise<void> | null = null
  private compressPromise: Promise<void> | null = null
  private compressRetryAtMs = 0
  private readonly taskReminderIntervalCycles: number
  private readonly taskReminderSeconds: number
  private lastTaskReminderCycle = 0
  private lastTaskReminderTimeMs = Date.now()
  /**
   * A failed attempt holds the pre-request reminder until a retry succeeds,
   * so retries during backoff do not accumulate reminder notices.
   */
  private taskReminderRetryHold = false
  /** The failed first attempt already appended its reminder since the last success. */
  private taskReminderInjectedSinceSuccess = false
  /** Unsubscribes the task-board change watcher that wakes a sleeping agent. */
  private unsubscribeTaskChanges: (() => void) | null = null
  /** The active model the context was last told about (`AgentState` in `loop.py`). */
  private announcedModel: { provider: string; model: string } = { provider: '', model: '' }
  private treeRebalancePromise: Promise<void> | null = null
  private readonly startedAt = new Date().toISOString()
  private readonly startupEnvironmentDiff: string | null
  private readonly startupLocaleDiff: string | null
  private resumeResolvers = new Set<() => void>()
  private errorBackoffResolvers = new Set<() => void>()
  private unsubscribeBrainUsage: (() => void) | null = null
  private unsubscribeBrainModelChange: (() => void) | null = null
  private unsubscribeContextReset: (() => void) | null = null
  private readonly waitForPluginSettledFn:
    ((options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>) | null
  private onRestartRequestedCallback: (() => void) | null = null
  private onUserErrorNoticeCallback: ((notice: UserErrorNotice) => Promise<void> | void) | null =
    null
  private readonly pendingReplyParticipants = new Map<string, PendingReplyParticipant>()
  private readonly closeHooks: Array<() => void> = []
  private readonly sleepStateListeners = new Set<(event: SleepTransitionEvent) => void>()
  private readonly beforeCycleListeners = new Set<() => void>()
  private _isThinking = false
  private _activeToolCallId: string | null = null
  private onActivityInterruptedCallback:
    ((evt: { kind: 'thinking' } | { kind: 'tool_call'; id: string; name: string }) => void) | null =
    null
  readonly recoveredFromRestartTool: boolean
  readonly startupReason: 'start' | 'restart' | 'bootstrap'
  /** The model the agent runs on came from the restored snapshot. */
  readonly restoredSnapshotModel: boolean
  /** Live channel metadata used to localize external channel sources. */
  private readonly channelMeta: ChannelMetadataQuery | undefined

  constructor(options: AgentRuntimeOptions) {
    this.channelMeta = options.channelMeta
    this.brain = options.brain
    this.memory = options.memory
    this.tools = options.tools ?? new ToolRegistry()
    this.systemPromptBuilder = options.systemPromptBuilder ?? null
    this.waitForPluginSettledFn = options.waitForPluginSettled ?? null
    this.shortTerm = new ShortTermMemory(options.shortTermDbPath, {
      maxTokens: options.shortTermMaxTokens,
      compressRatio: options.compressRatio,
      treeEnabled: options.treeEnabled,
      treeSpineCapFraction: options.treeSpineCapFraction,
      treeMergeReachDepth: options.treeMergeReachDepth,
      summaryBudgetRetries: options.summaryBudgetRetries,
      summaryBudgetTolerance: options.summaryBudgetTolerance,
      logStore: options.logStore,
    })
    this.inboxWatcher = new InboxWatcher(
      options.inbox
        ? {
            ...options.inbox,
            onPollError:
              options.inbox.onPollError ??
              ((err, filePath) => {
                // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
                log.error(tr('log.inbox_file_failed', { path: filePath, error: '' }), err)
              }),
          }
        : undefined,
    )
    this.identity = { name: options.identityName ?? '' }
    this.workspaceRoot = path.resolve(options.workspaceRoot?.trim() || process.cwd())
    this.codeJobs = options.codeJobs ?? null
    this.alarms = options.alarms ?? null
    this.triggerEngine = this.alarms
      ? new TriggerEngine({
          store: this.alarms,
          onDeliver: (payload) => this.deliverTriggerPayload(payload),
          ...(options.triggerConfig ? { config: options.triggerConfig } : {}),
        })
      : null
    this.lifecycleSource = null
    this.fileWatchSource = null
    this.webhookTriggerSource = null
    this.httpPollSource = null
    this.commandProbeSource = null
    if (this.triggerEngine && this.alarms) {
      this.triggerEngine.registerSource(new TimeTriggerSource(this.alarms, this.triggerEngine))
      this.triggerEngine.registerSource(new CronTriggerSource(this.alarms, this.triggerEngine))
      this.triggerEngine.registerSource(
        new MessageTriggerSource(this.inboxWatcher, this.alarms, this.triggerEngine),
      )
      this.triggerEngine.registerSource(
        new NoReplyTriggerSource(this.inboxWatcher, this.alarms, this.triggerEngine),
      )
      this.triggerEngine.registerSource(
        new IdleTriggerSource(this.inboxWatcher, this.triggerEngine),
      )
      this.lifecycleSource = new LifecycleTriggerSource(
        {
          tasks: options.tasks,
          bubbles: options.bubbles?.store,
          codeJobs: options.codeJobs ?? undefined,
        },
        this.triggerEngine,
      )
      this.triggerEngine.registerSource(this.lifecycleSource)
      this.fileWatchSource = new FileWatchTriggerSource({
        workspaceRoot: this.workspaceRoot,
        sink: this.triggerEngine,
        allowOutsideWorkspace: options.allowOutsideWorkspace,
        blockedPaths: options.blockedPaths,
        dataDir: options.dataDir,
        logsDirs: options.logsDirs,
      })
      this.triggerEngine.registerSource(this.fileWatchSource)

      const triggerConfig = this.triggerEngine.config
      if (triggerConfig.enableWebhook) {
        this.webhookTriggerSource = new WebhookTriggerSource({
          sink: this.triggerEngine,
          store: this.alarms,
          config: triggerConfig,
        })
        this.triggerEngine.registerSource(this.webhookTriggerSource)
      }
      if (triggerConfig.enableHttpPoll) {
        this.httpPollSource = new HttpPollTriggerSource({
          store: this.alarms,
          sink: this.triggerEngine,
          config: triggerConfig,
        })
        this.triggerEngine.registerSource(this.httpPollSource)
      }
      if (triggerConfig.enableCommandProbe) {
        this.commandProbeSource = new CommandProbeTriggerSource({
          store: this.alarms,
          sink: this.triggerEngine,
          config: triggerConfig,
          workspaceRoot: this.workspaceRoot,
        })
        this.triggerEngine.registerSource(this.commandProbeSource)
      }
    }
    this.interactionLog = options.interactionLog ?? null
    const alarmCount = this.liveTriggerCount()
    this.recoveredFromRestartTool = this.shortTerm.recoverPendingRestartToolCalls({
      alarmCount,
      environment: options.startupEnvironment ?? '',
      onRecovered: ({ id, toolName, content }) => {
        this.interactionLog?.logToolResult(id, toolName, content, false)
      },
    })
    this.startupReason =
      options.startupReason === 'bootstrap'
        ? 'bootstrap'
        : options.startupReason === 'restart' || this.recoveredFromRestartTool
          ? 'restart'
          : 'start'
    const dangling = this.shortTerm.cleanupIncompleteToolCalls()
    if (this.snapshotRestored) {
      log.info(
        `Restored short-term memory: ${this.shortTerm.all().length} messages` +
          (dangling > 0 ? ` (cleaned ${dangling} dangling)` : ''),
      )
    }
    // A pin an older version relied on; nothing refreshes it any more, so
    // left in place it would be reinjected into every context
    // (`application.py`: `short_term.unpin("codex_registry")`).
    this.shortTerm.unpin(LEGACY_STARTUP_PIN_ID)
    this.lastCompressGeneration = this.shortTerm.compressGeneration
    this.unsubscribeContextReset = this.shortTerm.onContextReset((reason) => {
      this.prefixSession?.requestRefresh(reason)
    })
    this.onRestartRequestedCallback = options.onRestartRequested ?? null
    this.tasks = options.tasks ?? null
    this.unsubscribeTaskChanges =
      this.tasks?.onTaskChange((event) => this.handleTaskChange(event)) ?? null
    this.taskReminderIntervalCycles = Math.max(
      0,
      Math.trunc(options.taskReminderIntervalCycles ?? 10),
    )
    this.taskReminderSeconds = Math.max(
      0.05,
      options.taskReminderSeconds ?? DEFAULT_TASK_REMINDER_SECONDS,
    )
    this.persons = options.persons ?? null
    this.usageStats = options.usageStats ?? null
    this.bubbles = options.bubbles ?? null
    this._subconscious = options.subconscious ?? null
    // The snapshot records the model the agent was last running on. It is
    // restored whenever a snapshot is restored, be it a requested restart, a
    // crash recovery or a plain stop and start (`is_restart = snapshot_valid` in
    // Python), so an instance that never spelled out a default provider keeps
    // the model it had selected instead of landing in setup mode.
    let restoredSnapshotModel = false
    if (this.snapshotRestored) {
      const saved = this.shortTerm.getModelState()
      if (saved.activeProvider && saved.activeModel) {
        // The saved ID may be one the provider replaced since.
        const migrate = options.migrateModelReference
        const activeModel = migrate
          ? migrate(saved.activeProvider, saved.activeModel)
          : saved.activeModel
        const preferredModel =
          saved.preferredProvider && saved.preferredModel && migrate
            ? migrate(saved.preferredProvider, saved.preferredModel)
            : saved.preferredModel
        try {
          if (
            saved.activeProvider !== this.brain.currentProvider ||
            activeModel !== this.brain.currentModel
          ) {
            this.brain.switchModel(saved.activeProvider, activeModel)
            log.info(`Restored model from snapshot: ${saved.activeProvider}/${activeModel}`)
          }
          restoredSnapshotModel = true
          // The snapshot also remembers the primary model a fallback moved away from.
          if (saved.preferredProvider && preferredModel) {
            this.brain.restoreFallbackState(saved.preferredProvider, preferredModel)
            log.info(
              `Restored fallback recovery target from snapshot: ${saved.preferredProvider}/${preferredModel}`,
            )
          }
        } catch (err) {
          // Provider may no longer be registered after config edit
          log.warn(
            `Could not restore previous model (${saved.activeProvider}/${activeModel}):`,
            err,
          )
        }
      }
    }
    this.restoredSnapshotModel = restoredSnapshotModel
    const savedPrefixEpoch = this.shortTerm.getPrefixEpoch()
    const savedModelState = this.shortTerm.getModelState()
    const hasRestoredHistory =
      this.shortTerm.all().length > 0 || this.shortTerm.listTreeNodes().length > 0
    const sameModelAcrossRestart =
      !savedModelState.activeProvider ||
      !savedModelState.activeModel ||
      (savedModelState.activeProvider === this.brain.currentProvider &&
        savedModelState.activeModel === this.brain.currentModel)
    let initialPrefixEpoch: PrefixEpochSnapshot | null =
      this.snapshotRestored && hasRestoredHistory && sameModelAcrossRestart
        ? savedPrefixEpoch
        : null
    if (
      initialPrefixEpoch !== null &&
      this.systemPromptBuilder &&
      initialPrefixEpoch.static_prompt_hash !== undefined
    ) {
      const currentStaticHash = this.systemPromptBuilder.buildDocument().staticPromptHash
      if (currentStaticHash !== initialPrefixEpoch.static_prompt_hash) {
        log.info(
          `Static system prompt changed across restart (saved=${initialPrefixEpoch.static_prompt_hash}, current=${currentStaticHash}); rotating prefix epoch`,
        )
        initialPrefixEpoch = null
      }
    }
    this.prefixSession = this.systemPromptBuilder
      ? new PrefixSession({
          promptBuilder: this.systemPromptBuilder,
          tools: this.tools,
          scopeLabel:
            options.prefixScopeLabel ??
            (options.identityName ? `runtime:${options.identityName}` : 'main'),
          emitDeltas: true,
          initialEpoch: initialPrefixEpoch,
          onEpochChange: (epoch) => this.shortTerm.setPrefixEpoch(epoch),
        })
      : null
    // A conversation handed to a sprite is claimed before any bubble sees it,
    // so the sprite router always runs first.
    this.inboxWatcher.addInterceptor((event) => this.spriteInboundRouter?.(event) ?? false)
    if (this.bubbles?.store) {
      this.inboxWatcher.addInterceptor(createBubbleMessageRouter(this.bubbles.store))
    }
    this.concurrencyHints = new ConcurrencyHintTracker(options.concurrencyHint)
    this.maxToolRounds = options.maxToolRounds ?? 8
    this.inboxBatchMax = options.inboxBatchMax ?? 10
    this.autoRecallEnabled = options.autoRecallEnabled ?? true
    this.autoRecallLimit = options.autoRecallLimit ?? 5
    this.autoRecallRelevanceThreshold = options.autoRecallRelevanceThreshold ?? 0.5
    this.enforceToolRequiredOption = options.enforceToolRequired
    this.backupDir = options.backupDir ?? null
    this.subconsciousIntervalCycles = options.subconsciousIntervalCycles ?? 0
    this.contextBudget = this.systemPromptBuilder
      ? new ContextBudgetMonitor(this.shortTerm, this.systemPromptBuilder, this.inboxWatcher, {
          threshold: options.contextBudgetWarnThreshold,
        })
      : null

    this.state = {
      is_running: true,
      is_sleeping: false,
      sleep_state: null,
      paused: options.paused ?? false,
      passive_mode: options.passiveMode ?? false,
      tick: options.tick ?? true,
      idle_sleep_seconds: options.idleSleepSeconds ?? 30,
      current_provider: this.brain.currentProvider,
      current_model: this.brain.currentModel,
      cycle_count: 0,
      // Setup mode only waits for a first model; a model restored from the
      // snapshot is one.
      setup_mode: (options.setupMode ?? false) && !restoredSnapshotModel,
      restart_requested: false,
      error_state: null,
    }
    this.onUserErrorNoticeCallback = options.onUserErrorNotice ?? null
    this.unsubscribeBrainModelChange = this.brain.onModelChange(() => {
      this.wakeErrorBackoff(true)
    })
    if (this.state.setup_mode) {
      log.warn('No active LLM provider; running in first-run setup mode')
    }
    // The model restored from the snapshot above is the starting point, not a switch.
    this.announcedModel = { provider: this.brain.currentProvider, model: this.brain.currentModel }
    this.startedAt = new Date().toISOString()
    this.startupEnvironmentDiff = options.startupEnvironmentDiff ?? null
    this.startupLocaleDiff = options.startupLocaleDiff ?? null

    if (this.usageStats || this.interactionLog) {
      this.unsubscribeBrainUsage = this.brain.onUsage((evt) => {
        this.usageStats?.recordLlmCall({
          scope: evt.scope,
          provider: evt.provider,
          model: evt.model,
          usage: evt.usage,
          durationMs: evt.durationMs,
        })
        // Calls made inside a bubble are written to that bubble's own log.
        if (evt.origin === 'bubble') return
        this.logBackgroundLlmUsage(evt)
      })
    }
  }

  get isLoopRunning(): boolean {
    return this.loopPromise !== null
  }

  /** Whether this process continues an earlier one because a snapshot was restored. */
  get snapshotRestored(): boolean {
    return this.shortTerm.loadedFromSnapshot
  }

  /**
   * Records the LLM usage of background roles in the interaction log
   * (`application.py:790-819`): summary, vision and long-term extraction
   * calls are not part of the conversation, but their cost and reasoning are.
   */
  private logBackgroundLlmUsage(evt: LlmUsageEvent): void {
    const log = this.interactionLog
    if (!log) return
    if (evt.scope === 'summary') {
      log.logSummaryLlmResponse({
        provider: evt.provider,
        model: evt.model,
        usage: evt.usage,
        contextHint: evt.contextHint,
        reasoningContent: evt.reasoningContent ?? null,
        thinking: evt.thinking ?? null,
        thinkingEffort: evt.thinkingEffort ?? null,
      })
    } else if (evt.scope === 'vision') {
      log.logVisionLlmResponse({
        provider: evt.provider,
        model: evt.model,
        usage: evt.usage,
        label: evt.label,
        reasoningContent: evt.reasoningContent ?? null,
        thinking: evt.thinking ?? null,
        thinkingEffort: evt.thinkingEffort ?? null,
      })
    } else if (evt.scope === 'memory_extract') {
      log.logLongTermLlmResponse({
        provider: evt.provider,
        model: evt.model,
        usage: evt.usage,
        usageSource: 'brain',
        operation: 'extract',
        reasoningContent: evt.reasoningContent ?? null,
      })
    }
  }

  /**
   * Rebalances the restored memory tree in the background when the configured
   * budget shrank or a node exceeds it (`short_term.py:schedule_tree_rebalance_if_needed`).
   *
   * Returns `false` when nothing is needed or a rebalance is already running.
   * A failed summary call leaves the tree unchanged; the next start checks again.
   */
  scheduleTreeRebalance(): boolean {
    if (this.treeRebalancePromise) return false
    // Without a model there is nothing to merge the nodes with.
    if (this.state.setup_mode) return false
    if (!this.shortTerm.treeEnabled || !this.shortTerm.tree.needsRebalance()) return false
    this.treeRebalancePromise = (async () => {
      try {
        await this.shortTerm.rebalanceTreeIfNeeded(this.brain)
      } catch (err) {
        memoryLog.error('Background memory-tree rebalance failed', err)
      } finally {
        this.treeRebalancePromise = null
      }
    })()
    memoryLog.info('Scheduled memory tree budget rebalance in background')
    return true
  }

  /**
   * Queues the notice the agent reads first (`application.py:1090-1124`):
   * after a restart "the system restarted" plus the alarms that were restored
   * and whatever changed in the runtime environment; on a fresh start only
   * when the environment or the runtime language changed. Nothing is queued
   * in setup mode. In passive mode the notice waits for the next real event
   * instead of starting a cycle.
   *
   * Returns whether a notice was queued.
   */
  emitStartupNotice(
    options: {
      /** Text describing what changed in the runtime environment (`envDiff`); defaults to the configured one. */
      environment?: string | null
      /** Text describing a change of the runtime language (`localeDiff`); defaults to the configured one. */
      localeChange?: string | null
      /** Pending alarms restored from disk; defaults to the alarm store's. */
      restoredAlarms?: number
      now?: Date
    } = {},
  ): boolean {
    if (this.state.setup_mode) return false
    const pad = (n: number) => String(n).padStart(2, '0')
    const now = options.now ?? new Date()
    const time = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
    const environment =
      options.environment !== undefined ? options.environment : this.startupEnvironmentDiff
    const localeChange =
      options.localeChange !== undefined ? options.localeChange : this.startupLocaleDiff
    let content: string
    // "Restarted" means an earlier snapshot was restored, whatever asked for
    // the restart; a restart without a snapshot is a fresh start.
    if (this.snapshotRestored) {
      content = tr('startup.system_restarted', { time })
      const restoredAlarms = options.restoredAlarms ?? this.liveTriggerCount()
      if (restoredAlarms > 0) {
        content += tr('startup.alarms_restored', { count: restoredAlarms })
      }
      for (const change of [environment, localeChange]) {
        if (change) content += tr('startup.environment_fragment', { changes: change })
      }
    } else {
      const changes = [environment, localeChange].filter((change): change is string =>
        Boolean(change),
      )
      if (changes.length === 0) return false
      content = tr('startup.system_started', {
        time,
        environment: changes.join(tr('startup.env_separator')),
      })
    }
    this.inboxWatcher.push(
      { participant_id: 'system', content, source: 'system' },
      { wake: !this.state.passive_mode },
    )
    return true
  }

  /**
   * Marks bubbles that a previous process left `running` as `interrupted` and
   * tells the main thread about them. The notice names each bubble so the main
   * line can decide whether to resume it with `bubble_spawn(bubble_id=...)` or
   * ignore it. Nothing is queued in setup mode, and passive mode only queues
   * the notice without waking the loop.
   */
  recoverInterruptedBubbles(now = new Date()): Bubble[] {
    const recovered = this.bubbles?.store.recoverInterruptedOnStartup(now) ?? []
    if (recovered.length === 0 || this.state.setup_mode) return recovered
    const lines = [tr('bubble.interrupted_notice_header', { count: recovered.length })]
    for (const bubble of recovered) {
      lines.push(
        tr('bubble.interrupted_notice_item', {
          id: bubble.id,
          goal: bubble.goal,
          cycles: bubble.cycles_used,
          max_cycles: bubble.max_cycles,
          participant: bubble.participant_id || tr('bubble.interrupted_unbound'),
          last_activity: bubble.last_activity,
        }),
      )
      if (bubble.participant_id && bubble.handoff_notice_active) {
        // The participant was told the bubble took over; it is still waiting.
        lines.push(tr('bubble.interrupted_notice_waiting', { participant: bubble.participant_id }))
      }
      lines.push(tr('bubble.interrupted_notice_hint', { id: bubble.id }))
    }
    this.inboxWatcher.push(
      { participant_id: 'system', content: lines.join('\n'), source: 'system' },
      { wake: !this.state.passive_mode },
    )
    return recovered
  }

  /**
   * Writes the hand-over marker for the new and the old process
   * (`application.py:1226-1243`). Safe to call right after start-up.
   */
  writeInstanceStatus(
    statusPath: string,
    options: { startupReason?: 'bootstrap' | 'restart' | 'start' } = {},
  ): void {
    const isRestart = this.snapshotRestored
    atomicWriteJsonSync(statusPath, {
      pid: process.pid,
      started_at: this.startedAt,
      is_restart: isRestart,
      startup_reason: options.startupReason ?? (isRestart ? 'restart' : 'start'),
      setup_mode: this.state.setup_mode,
      agent_loop_started: !this.state.setup_mode,
      messages_restored: this.shortTerm.all().length,
      alarms_restored: this.liveTriggerCount(),
    })
  }

  get isThinking(): boolean {
    return this._isThinking
  }

  get activeToolCallId(): string | null {
    return this._activeToolCallId
  }

  get subconscious(): SubconsciousScheduler | null {
    return this._subconscious
  }

  setSubconscious(scheduler: SubconsciousScheduler | null): void {
    this._subconscious = scheduler
  }

  /**
   * Routes inbound messages of conversations handed to sprites to their
   * sprite. Installed ahead of the bubble router; `null` hands everything
   * to the main line again.
   */
  setSpriteInboundRouter(router: InboundInterceptor | null): void {
    this.spriteInboundRouter = router
  }

  refreshSystemPrompt(): void {
    this.systemPromptBuilder?.refresh()
    this.prefixSession?.requestRefresh('manual')
    // Clear the persisted snapshot so a restart before the next turn does not
    // restore the pre-refresh prompt, while keeping the in-memory active epoch
    // intact for any in-flight turn or synchronous full-bubble fork.
    if (this.prefixSession) {
      this.shortTerm.setPrefixEpoch(null)
    }
  }

  updateHotConfig(patch: {
    inboxBatchMax?: number
    autoRecallEnabled?: boolean
    autoRecallLimit?: number
    autoRecallRelevanceThreshold?: number
    concurrencyHintWindowSeconds?: number
    concurrencyHintThreshold?: number
    concurrencyHintCooldownSeconds?: number
  }): void {
    if (typeof patch.inboxBatchMax === 'number' && patch.inboxBatchMax >= 1) {
      this.inboxBatchMax = Math.trunc(patch.inboxBatchMax)
    }
    if (typeof patch.autoRecallEnabled === 'boolean') {
      this.autoRecallEnabled = patch.autoRecallEnabled
    }
    if (typeof patch.autoRecallLimit === 'number' && patch.autoRecallLimit >= 1) {
      this.autoRecallLimit = Math.trunc(patch.autoRecallLimit)
    }
    if (
      typeof patch.autoRecallRelevanceThreshold === 'number' &&
      patch.autoRecallRelevanceThreshold >= 0 &&
      patch.autoRecallRelevanceThreshold <= 1
    ) {
      this.autoRecallRelevanceThreshold = patch.autoRecallRelevanceThreshold
    }
    this.concurrencyHints.configure({
      windowSeconds: patch.concurrencyHintWindowSeconds,
      threshold: patch.concurrencyHintThreshold,
      cooldownSeconds: patch.concurrencyHintCooldownSeconds,
    })
  }

  enqueue(msg: Omit<QueuedInboundMessage, 'received_at'>): QueuedInboundMessage {
    const receivedAt = new Date().toISOString()
    const entry: QueuedInboundMessage = {
      ...msg,
      received_at: receivedAt,
    }
    this.inboxWatcher.push({
      participant_id: msg.sender_id,
      content: msg.content,
      conversation_id: msg.conversation_id,
      source: msg.source,
      timestamp: receivedAt,
      attachments: msg.attachments,
      raw: msg.raw,
    })
    if (isExternalUserParticipant(msg.sender_id, msg.source)) {
      const pending = this.trackPendingReplyParticipant(
        msg.sender_id,
        msg.conversation_id,
        msg.source,
      )
      const activeError = this.state.error_state
      if (activeError && activeError.recovery_action !== 'compressing') {
        void this.notifyParticipantOfError(pending, activeError.category, false)
      }
    }
    return entry
  }

  pushEvent(event: IncomingEvent, options?: { wake?: boolean }): string {
    return this.inboxWatcher.push(event, options)
  }

  setOnUserErrorNotice(fn: ((notice: UserErrorNotice) => Promise<void> | void) | null): void {
    this.onUserErrorNoticeCallback = fn
  }

  /** Clears a participant's pending-reply tracking once the agent replies to them. */
  markParticipantReplied(participantId: string): void {
    const pid = participantId.trim()
    if (!pid) return
    this.pendingReplyParticipants.delete(pid)
  }

  pause(): number {
    this.state.paused = true
    this.inboxWatcher.wake()
    this.wakeErrorBackoff(false)
    // Bubbles are not stopped by suspending the main calls; they park at their next step.
    this.bubbles?.store.setPaused(true)
    const cancelled = this.brain.suspendMainCalls()
    if (cancelled > 0) log.info(tr('loop.pause_interrupted', { count: cancelled }))
    return cancelled
  }

  /**
   * Wakes a paused or resting loop. `tick: true` opens the next round with one
   * `<heartbeat>`, the main line's own idle signal, so a loop that has no idle
   * tick of its own still gets a prompt for that one round; a round that already
   * has messages skips it.
   */
  resume(options: { tick?: boolean } = {}): void {
    if (options.tick) this.manualTickPending = true
    this.state.paused = false
    this.bubbles?.store.setPaused(false)
    this.brain.resumeMainCalls()
    this.wakeErrorBackoff(true)
    for (const resolve of [...this.resumeResolvers]) {
      this.resumeResolvers.delete(resolve)
      resolve()
    }
    this.inboxWatcher.wake()
  }

  setOnRestartRequested(fn: (() => void) | null): void {
    this.onRestartRequestedCallback = fn
  }

  setOnActivityInterrupted(
    fn:
      | ((evt: { kind: 'thinking' } | { kind: 'tool_call'; id: string; name: string }) => void)
      | null,
  ): void {
    this.onActivityInterruptedCallback = fn
  }

  syncModelState(): void {
    const recovery = this.brain.getRecoveryTarget()
    this.shortTerm.saveModelState({
      activeProvider: this.brain.currentProvider,
      activeModel: this.brain.currentModel,
      preferredProvider: recovery?.provider ?? '',
      preferredModel: recovery?.model ?? '',
    })
  }

  requestRestart(): void {
    this.state.restart_requested = true
    this.inboxWatcher.wake()
    this.wakeErrorBackoff(false)
    for (const resolve of [...this.resumeResolvers]) {
      this.resumeResolvers.delete(resolve)
      resolve()
    }
    if (this.loopAbort) {
      this.loopAbort.abort(new Error('AgentLoop restart requested'))
    }
    this.onRestartRequestedCallback?.()
  }

  /**
   * Starts the persistent serialized background AgentLoop (matching Python `AgentLoop.run()`),
   * including alarm polling, idle rest / `<heartbeat>` tick, pause/resume, and recovery.
   */
  startLoop(): void {
    if (this.loopPromise) return
    const ac = new AbortController()
    this.loopAbort = ac
    this.state.is_running = true
    log.info('AgentLoop started')
    // Dropped files keep queueing up while the loop rests or waits for setup.
    this.inboxWatcher.start()

    if (this.triggerEngine) {
      this.triggerEngine.start()
    }
    // Startup recovery (interrupted bubbles, restored state) has already run
    // by the time the loop starts; lifecycle `startup` triggers observe it once.
    this.lifecycleSource?.notifyStartup({
      startup_reason: this.startupReason,
      restored_messages: this.shortTerm.all().length,
      live_triggers: this.liveTriggerCount(),
    })

    this.loopPromise = (async () => {
      if (this.state.passive_mode && !this.recoveredFromRestartTool && !ac.signal.aborted) {
        await this.rest(ac.signal)
      }
      while (!ac.signal.aborted && !this.state.restart_requested) {
        if (this.state.setup_mode) {
          await this.rest(ac.signal)
          continue
        }
        if (this.state.paused) {
          await this.pauseRest(ac.signal)
          continue
        }
        try {
          const outcome = await this.runSerialized(() => this.executeSingleCycle(ac.signal, true))
          this.clearErrorState()
          if (!outcome.hadToolCalls) {
            this.pendingReplyParticipants.clear()
          }
          if (outcome.shouldRest && !ac.signal.aborted && !this.state.restart_requested) {
            await this.rest(ac.signal)
          }
        } catch (err) {
          if (err instanceof RestartRequestedError) {
            this.state.restart_requested = true
            break
          }
          if (ac.signal.aborted || err instanceof ModelCallSuspendedError) {
            if (err instanceof ModelCallSuspendedError) log.info(tr('loop.pause_cycle_stopped'))
            this.resetErrorCounters()
            continue
          }
          // Failed attempts retry executeSingleCycle without incrementing
          // cycle_count. Do not let each retry run the pre-request reminder
          // again; the retry that eventually succeeds catches up below.
          this.taskReminderRetryHold = true
          await this.handleCycleError(err, ac.signal)
        }
      }
      this.state.is_running = false
      log.info('AgentLoop stopped')
    })()
  }

  async stopLoop(): Promise<void> {
    this.inboxWatcher.stop()
    this.triggerEngine?.stop()
    if (this.loopAbort) {
      this.loopAbort.abort(new Error('AgentLoop stopping'))
      this.loopAbort = null
    }
    this.inboxWatcher.wake()
    this.wakeErrorBackoff(false)
    for (const resolve of [...this.resumeResolvers]) {
      this.resumeResolvers.delete(resolve)
      resolve()
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {})
      this.loopPromise = null
    }
    this.bubbles?.cancelAll()
    if (this.compressPromise) {
      await this.compressPromise.catch(() => {})
    }
  }

  /**
   * Runs one deterministic trigger evaluation pass. Kept as the direct entry
   * point for tests that used to claim due alarms here.
   */
  checkDueAlarms(now = new Date()): number {
    return this.triggerEngine ? this.triggerEngine.evaluateTick(now) : 0
  }

  /** Number of loaded triggers that are still alive (active or paused). */
  private liveTriggerCount(): number {
    if (!this.alarms) return 0
    return this.alarms
      .listRecords({ status: 'all' })
      .filter((record) => record.state.status === 'active' || record.state.status === 'paused')
      .length
  }

  /** Turns a gated trigger delivery into an inbox event that wakes the loop. */
  private deliverTriggerPayload(payload: TriggerDeliveryPayload): void {
    const content = this.triggerEngine?.formatTriggerDelivery(payload) ?? payload.record.message
    this.inboxWatcher.push({
      participant_id: 'alarm',
      content,
      conversation_id: null,
      source: 'alarm',
    })
  }

  /**
   * Executes one inbound turn (serialized across concurrent callers), running
   * multi-round tool calls up to `maxToolRounds` until the model finishes.
   *
   * A compression the turn scheduled is background work in the continuous
   * loop; here the turn waits for it, so it returns with the context the next
   * request would see.
   */
  async stepOnce(signal?: AbortSignal): Promise<string | null> {
    return this.runSerialized(async () => {
      if (this.inboxWatcher.size === 0) return null
      let lastContent = ''
      for (let round = 0; round < this.maxToolRounds; round += 1) {
        const outcome = await this.executeSingleCycle(signal, false)
        lastContent = outcome.content
        if (!outcome.hadToolCalls) break
      }
      if (this.compressPromise) {
        await this.compressPromise.catch(() => {})
      }
      return lastContent
    })
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serializeChain.then(fn, fn)
    this.serializeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private syncTaskPins(): void {
    if (!this.tasks) return
    const active = this.tasks
      .list()
      .filter((t) => t.status === 'pending' || t.status === 'in_progress')
    if (active.length === 0) {
      this.shortTerm.unpin(TASK_BOARD_PIN_ID)
      return
    }
    const lines: string[] = []
    for (let i = 0; i < active.length; i += 1) {
      if (i >= TASK_BOARD_MAX_TASKS) {
        lines.push(tr('loop.task_board_more', { count: active.length - i }))
        break
      }
      const t = active[i]!
      const suffix = t.details.trim() ? tr('loop.task_details_hint') : ''
      lines.push(`- [${t.id}] [${t.status}] ${t.description}${suffix}`)
    }
    const content = lines.join('\n')
    const existing = this.shortTerm.listPinned().find((p) => p.pin_id === TASK_BOARD_PIN_ID)
    if (!existing || existing.content !== content) {
      this.shortTerm.pin(TASK_BOARD_PIN_ID, tr('loop.task_pin_label'), content, {
        systemManaged: true,
      })
    }
  }

  /** Tasks that still need the agent's attention. */
  private activeTasks(): TaskRecord[] {
    if (!this.tasks) return []
    return this.tasks.list().filter((t) => t.status === 'pending' || t.status === 'in_progress')
  }

  /**
   * Adds a one-line task reminder once `taskReminderIntervalCycles` cycles or
   * `taskReminderSeconds` have passed since the previous one, whichever comes
   * first. Completed and cancelled tasks are purged on the same cadence
   * (`loop.py:_task_reminder`). The task board pin already lists the tasks, so
   * the reminder only says how many are open.
   *
   * Returns whether a reminder was actually appended.
   */
  private taskReminder(): boolean {
    if (!this.tasks) return false
    const cycleDue =
      this.state.cycle_count - this.lastTaskReminderCycle >= this.taskReminderIntervalCycles
    const timeDue = Date.now() - this.lastTaskReminderTimeMs >= this.taskReminderSeconds * 1000
    if (!cycleDue && !timeDue) return false
    this.lastTaskReminderCycle = this.state.cycle_count
    this.lastTaskReminderTimeMs = Date.now()
    const purged = this.tasks.purgeCompleted()
    if (purged > 0) log.debug(`Auto-purged ${purged} completed tasks`)
    const active = this.activeTasks()
    if (active.length === 0) return false
    this.shortTerm.append({
      role: 'user',
      content: tr('loop.task_reminder', { count: active.length }),
      source: 'task_reminder',
    })
    this.interactionLog?.logTaskReminder(active.map(taskLogRecord), 'cycle')
    log.debug(`Task reminder injected: ${active.length} active tasks`)
    return true
  }

  /**
   * Wakes a sleeping agent only when the task board actually changes, and
   * names the changed task. The passage of time never does this: an unchanged
   * task set does not interrupt rest or the `sleep` tool.
   */
  private handleTaskChange(event: TaskChangeEvent): void {
    if (!this.state.is_sleeping) return
    const added = event.previousStatus === null
    const deleted = event.status === 'deleted'
    const change = tr(
      added
        ? 'loop.task_change_added'
        : deleted
          ? 'loop.task_change_deleted'
          : 'loop.task_change_updated',
    )
    const status = deleted
      ? (event.previousStatus ?? 'deleted')
      : !added && event.previousStatus !== event.status
        ? `${event.previousStatus} → ${event.status}`
        : event.status
    this.inboxWatcher.push({
      participant_id: 'system',
      content: tr('loop.task_change_wakeup', {
        change,
        id: event.taskId,
        status,
        description: event.description,
      }),
      source: 'task_reminder',
    })
    log.debug(`Task change interrupted sleep: ${event.taskId} (${event.status})`)
  }

  /**
   * Tells the model when the active model changed since its previous request
   * (`loop.py:438-466`). The wording separates a failure fallback from the
   * automatic switch-back and from a manual `switch_model`.
   */
  private announceModelSwitch(): { switched: boolean; manual: boolean } {
    const current = { provider: this.brain.currentProvider, model: this.brain.currentModel }
    if (
      current.provider === this.announcedModel.provider &&
      current.model === this.announcedModel.model
    ) {
      return { switched: false, manual: false }
    }
    this.announcedModel = current
    this.state.current_provider = current.provider
    this.state.current_model = current.model
    const cause = this.brain.consumeSwitchCause()
    const noticeKey =
      cause === 'fallback'
        ? 'loop.model_fallback'
        : cause === 'recovery'
          ? 'loop.model_restored'
          : 'loop.model_switched'
    this.shortTerm.append({
      role: 'user',
      content: tr(noticeKey, { provider: current.provider, model: current.model }),
      source: 'model_switch',
    })
    return { switched: true, manual: cause === null }
  }

  private injectPersonaCards(batch: IncomingEvent[]): void {
    if (!this.persons) return
    for (const event of batch) {
      const person = this.persons.findByParticipant(event.participant_id, event.conversation_id)
      if (!person) continue
      const alreadyPresent = this.shortTerm
        .all()
        .some((m) => m.source === 'persona' && m.person_id === person.person_id)
      if (alreadyPresent) continue
      const card = this.persons.renderCard(person)
      if (!card) continue
      this.shortTerm.append({
        role: 'user',
        content: card,
        source: 'persona',
        person_id: person.person_id,
      })
      log.debug(`Injected persona card for ${person.person_id}`)
    }
  }

  private getRecalledIds(): Set<string> {
    const ids = new Set<string>()
    for (const m of this.shortTerm.all()) {
      for (const id of m.recalled_memory_ids ?? []) {
        ids.add(id)
      }
    }
    return ids
  }

  /**
   * Relevance cut-off for automatic recall. The configured threshold only
   * describes vector similarity. A store ranked lexically without an embedder
   * already returns its best matches in order, and those scores are shares of
   * query weight rather than similarities, so applying the threshold would
   * only discard them.
   */
  private autoRecallThreshold(): number {
    return this.memory.embedderName === 'noop' ? 0 : this.autoRecallRelevanceThreshold
  }

  private async autoRecall(queryText: string, signal?: AbortSignal): Promise<void> {
    // A backend without a search engine (the `file` backend) must be inspected
    // through its files, so automatic recall is skipped for it.
    if (!this.autoRecallEnabled || !this.memory.supportsSearch || !queryText.trim()) return
    const excluded = this.getRecalledIds()
    log.debug('Starting long-term auto-recall')
    let fresh: MemoryRecord[] = []
    try {
      const hits = await this.memory.search(
        {
          query: queryText,
          top_k: this.autoRecallLimit,
          threshold: this.autoRecallThreshold(),
        },
        signal,
      )
      fresh = hits.filter((m) => !excluded.has(m.id))
    } catch (err) {
      // Auto-recall failure must never break the main loop
      log.warn('Long-term auto-recall query failed, skipping:', err)
    }

    // One active-only hop adds a compact relation block at the tail of the
    // recalled message, so even a query that ranks no memory can surface a
    // known relationship without touching the prompt prefix.
    let relations: GraphEdge[] = []
    if (typeof this.memory.queryGraph === 'function') {
      try {
        const graph = await this.memory.queryGraph(
          { query: queryText, maxHops: 1, maxEdges: 5 },
          signal,
        )
        relations = graph.edges
      } catch (err) {
        log.warn('Long-term auto-recall relation query failed, skipping:', err)
      }
    }

    if (fresh.length === 0 && relations.length === 0) return
    const lines: string[] = []
    if (fresh.length > 0) {
      lines.push(tr('loop.auto_recall_title'))
      for (let i = 0; i < fresh.length; i += 1) {
        const m = fresh[i]!
        lines.push(
          tr('loop.auto_recall_item', {
            index: i + 1,
            id: m.id,
            category: m.category,
            content: m.content,
          }),
        )
      }
    }
    if (relations.length > 0) {
      lines.push(tr('loop.auto_recall_relations_title'))
      relations.forEach((edge, index) => {
        lines.push(
          tr('loop.auto_recall_relation_item', {
            index: index + 1,
            subject: edge.subject_name,
            predicate: edge.predicate,
            object: edge.object_name,
          }),
        )
      })
    }
    this.shortTerm.append({
      role: 'user',
      content: lines.join('\n'),
      recalled_memory_ids: fresh.map((m) => m.id),
      source: 'auto_recall',
    })
    if (fresh.length > 0) this.interactionLog?.logAutoRecall(queryText, fresh)
    log.debug(
      `Auto-recalled ${fresh.length} long-term memories and ${relations.length} relation(s)`,
    )
  }

  private runBeforeCycleHooks(): void {
    for (const listener of [...this.beforeCycleListeners]) {
      try {
        listener()
      } catch (err) {
        log.warn('Before-cycle hook failed:', err)
      }
    }
  }

  onBeforeCycle(listener: () => void): () => void {
    this.beforeCycleListeners.add(listener)
    return () => {
      this.beforeCycleListeners.delete(listener)
    }
  }

  onSleepStateChange(listener: (event: SleepTransitionEvent) => void): () => void {
    this.sleepStateListeners.add(listener)
    return () => {
      this.sleepStateListeners.delete(listener)
    }
  }

  notifySleepEnter(state: SleepState, source: SleepTransitionSource): void {
    this.state.is_sleeping = true
    this.state.sleep_state = state
    const event: SleepTransitionEvent = { kind: 'enter', state, source }
    for (const listener of [...this.sleepStateListeners]) {
      try {
        listener(event)
      } catch (err) {
        log.warn('Sleep enter listener failed:', err)
      }
    }
  }

  notifySleepExit(
    previousState: SleepState,
    outcome: SleepExitOutcome,
    source: SleepTransitionSource,
  ): void {
    this.state.is_sleeping = false
    this.state.sleep_state = null
    const event: SleepTransitionEvent = { kind: 'exit', previousState, outcome, source }
    for (const listener of [...this.sleepStateListeners]) {
      try {
        listener(event)
      } catch (err) {
        log.warn('Sleep exit listener failed:', err)
      }
    }
  }

  private async executeSingleCycle(
    signal: AbortSignal | undefined,
    continuousMode: boolean,
  ): Promise<{ content: string; hadToolCalls: boolean; shouldRest: boolean }> {
    // A manual resume's heartbeat is for one round only: a round that already
    // has messages does not need it, so the flag is consumed either way.
    const manualTick = this.manualTickPending
    this.manualTickPending = false
    this.brain.resumeMainCalls()
    this.syncTaskPins()
    const reinjectedPins = this.shortTerm.reinjectMissingPins()
    if (reinjectedPins.length > 0) {
      this.interactionLog?.logPinReinjected(
        reinjectedPins.map((item) => ({
          pin_id: item.pin_id,
          label: item.label,
          content: item.content,
        })),
      )
    }
    const beforeHookLen = this.shortTerm.all().length
    this.runBeforeCycleHooks()
    const injectedTrayMessages = this.shortTerm
      .all()
      .slice(beforeHookLen)
      .filter((msg) => msg.source === 'attention_tray')
    const fullTrayInjectedThisCycle = injectedTrayMessages.length > 0
    for (const msg of injectedTrayMessages) {
      if (typeof msg.content === 'string') {
        this.interactionLog?.logMessageIn({
          participant_id: 'attention:tray',
          content: msg.content,
          source: 'attention_tray',
        })
      }
    }

    const pending = this.inboxWatcher.getPending()
    const batch = pending.slice(0, this.inboxBatchMax)
    if (pending.length > this.inboxBatchMax) {
      this.inboxWatcher.requeueFront(pending.slice(this.inboxBatchMax))
    }

    if (batch.length > 0) {
      const effectiveBatch = fullTrayInjectedThisCycle
        ? batch.filter((evt) => evt.source !== 'attention_tray')
        : batch
      for (const evt of effectiveBatch) {
        if (isExternalUserParticipant(evt.participant_id, evt.source)) {
          this.trackPendingReplyParticipant(
            evt.participant_id,
            evt.conversation_id ?? null,
            evt.source ?? 'rest',
          )
        }
        this.interactionLog?.logMessageIn({
          participant_id: evt.participant_id,
          content: evt.content,
          source: evt.source,
          attachments: evt.attachments,
          conversation_id: evt.conversation_id,
        })
      }
      const trayEvents = effectiveBatch.filter((evt) => evt.source === 'attention_tray')
      const nonTrayEvents = effectiveBatch.filter((evt) => evt.source !== 'attention_tray')
      if (nonTrayEvents.length > 0) {
        this.injectPersonaCards(nonTrayEvents)
        const content = buildContentBlocks(nonTrayEvents, this.channelMeta)
        const sources = [...new Set(nonTrayEvents.map((e) => e.source))].sort().join(' + ')
        this.shortTerm.append({
          role: 'user',
          content,
          source: sources,
        })
        if (this.bubbles) {
          // Conversations an active bubble has taken over do not count.
          const concurrencyHint = this.concurrencyHints.observe(nonTrayEvents, this.bubbles.store)
          if (concurrencyHint) {
            this.shortTerm.append({
              role: 'user',
              content: tr('loop.concurrency_hint', { count: concurrencyHint.count }),
              source: 'concurrency_hint',
            })
            log.info(
              `Injected concurrency hint for ${concurrencyHint.count} active conversation(s)`,
            )
          }
        }
      }
      for (const trayEvent of trayEvents) {
        this.shortTerm.append({
          role: 'user',
          content: trayEvent.content,
          source: 'attention_tray',
        })
      }
      if (effectiveBatch.length > 1) {
        const participants = new Set(effectiveBatch.map((e) => e.participant_id))
        log.debug(
          `Processing ${effectiveBatch.length} batched messages from ${participants.size} participant(s)`,
          { participants: [...participants] },
        )
      } else if (effectiveBatch.length === 1) {
        log.debug(`Processing message from ${effectiveBatch[0]!.participant_id}`)
      }
      if (nonTrayEvents.length > 0) {
        const combinedText = nonTrayEvents
          .map((e) => e.content)
          .filter(Boolean)
          .join(' ')
        await this.autoRecall(combinedText, signal)
      }
    }

    // Put a due reminder in front of the model request, as `loop.py` does. It
    // must not be appended after the response: a cycle that then rests would
    // leave the notice looking like it was delivered while the agent slept.
    // Skip this once an attempt failed; the successful retry catches up at
    // the end of the cycle instead of repeating the reminder on every retry.
    if (!this.taskReminderRetryHold && this.taskReminder()) {
      this.taskReminderInjectedSinceSuccess = true
    }

    // Loop when an explicit `switch_model` interrupts an in-flight `brain.think()`
    // so we immediately re-announce the switch, rotate the PrefixSession epoch
    // (recomputing vision-filtered tools & `[TOOL_STATE]`), and retry on the new model.
    // Automatic temporary fallback and recovery remain inside `Brain.think()`,
    // keeping the primary model's warm prefix intact.
    const MAX_CYCLE_MODEL_SWITCH_INTERRUPTS = 8
    let modelSwitchInterrupts = 0
    let systemPrompt!: string
    let toolDefs!: ToolDefinition[]
    let response!: LLMResponse
    let thinkingEffort!: string | null
    let durationMs!: number

    for (;;) {
      if (this.waitForPluginSettledFn) {
        await this.waitForPluginSettledFn({ signal })
      }

      const modelSwitch = this.announceModelSwitch()
      if (modelSwitch.manual) {
        this.prefixSession?.requestRefresh('model_switch')
      }
      if (this.shortTerm.compressGeneration !== this.lastCompressGeneration) {
        this.lastCompressGeneration = this.shortTerm.compressGeneration
        this.prefixSession?.requestRefresh('compression')
      }
      if (!this.prefixSession && modelSwitch.manual) {
        this.systemPromptBuilder?.refresh()
      }

      const preparedPrefix: PreparedTurnPrefix | null = this.prefixSession
        ? this.prefixSession.prepareTurn({ modelHasVision: this.brain.currentModelHasVision })
        : null
      systemPrompt = preparedPrefix?.systemPrompt ?? this.systemPromptBuilder?.build() ?? ''
      toolDefs =
        preparedPrefix?.toolDefs ??
        this.tools.definitions({ modelHasVision: this.brain.currentModelHasVision })

      if (modelSwitchInterrupts === 0) {
        this.contextBudget?.onCycle()
      }
      // Skills that failed to load are still listed nowhere, but the model may
      // remember them from earlier cycles; say so once instead of letting it
      // assume they are available (`loop.py:405-415`).
      const skillWarnings = this.systemPromptBuilder?.consumeSkillLoadWarnings() ?? []
      if (skillWarnings.length > 0) {
        this.shortTerm.append({
          role: 'user',
          content: [
            tr('loop.skill_warning_title'),
            ...skillWarnings.map((warning) => `- ${warning}`),
            tr('loop.skill_warning_tail'),
          ].join('\n'),
          source: 'skill_warning',
        })
        log.warn(`Injected ${skillWarnings.length} skill load warning(s) into model context`)
      }

      // Idle heartbeat tick when continuous loop wakes with no events and no open tool chain
      if (modelSwitchInterrupts === 0) {
        const allMsgs = this.shortTerm.all()
        const lastAssistant = [...allMsgs].reverse().find((m) => m.role === 'assistant')
        const lastMsg = allMsgs.at(-1)
        if (
          continuousMode &&
          (this.state.tick || manualTick) &&
          batch.length === 0 &&
          reinjectedPins.length === 0 &&
          (!lastAssistant || lastAssistant.stop_reason !== 'tool_use') &&
          (!lastMsg || lastMsg.role !== 'user')
        ) {
          this.shortTerm.append({
            role: 'user',
            content: `<${TICK_TAG}>`,
            source: 'tick',
          })
          this.interactionLog?.logMessageTick(`<${TICK_TAG}>`)
        }
      }

      if (preparedPrefix?.deltaMessage) {
        this.shortTerm.append(preparedPrefix.deltaMessage)
      }

      if (systemPrompt) {
        this.interactionLog?.logSystemPrompt(systemPrompt)
      }

      const brainSnap = this.brain.modelConfigSnapshot()
      thinkingEffort = brainSnap.thinking_effort
      this.interactionLog?.logThinkingStart(
        this.state.cycle_count,
        thinkingEffort !== null,
        thinkingEffort,
      )
      const startedAt = Date.now()
      this._isThinking = true
      try {
        response = await this.brain.think(
          this.shortTerm.buildContext(),
          systemPrompt,
          signal,
          toolDefs.length > 0 ? toolDefs : undefined,
          'main',
          {
            propagateModelSwitchInterrupt: true,
            ...(preparedPrefix
              ? { prefixEpochId: preparedPrefix.epochId, prefixLocale: preparedPrefix.locale }
              : {}),
          },
        )
        durationMs = Math.max(0, Date.now() - startedAt)
        break
      } catch (err) {
        if (err instanceof ModelCallInterruptedError) {
          modelSwitchInterrupts += 1
          if (modelSwitchInterrupts > MAX_CYCLE_MODEL_SWITCH_INTERRUPTS) {
            this.onActivityInterruptedCallback?.({ kind: 'thinking' })
            throw err
          }
          log.info(
            tr('brain.switch.retry_with_active', {
              provider: err.provider,
              model: err.model,
            }),
          )
          continue
        }
        this.onActivityInterruptedCallback?.({ kind: 'thinking' })
        throw err
      } finally {
        this._isThinking = false
      }
    }

    const hasCommunicateTool = toolDefs.some((d) => d.name === 'communicate')
    const enforceToolRequired =
      this.enforceToolRequiredOption ?? (hasCommunicateTool || continuousMode)
    this.state.current_provider = response.provider
    this.state.current_model = response.model
    this.interactionLog?.logLlmResponse({
      reasoning_content: response.reasoningContent ?? null,
      content: response.content,
      tool_calls: response.toolCalls,
      stop_reason: response.stopReason,
      model: response.model,
      usage: response.usage,
      provider: response.provider,
      thinking: thinkingEffort !== null,
      thinking_effort: thinkingEffort,
      duration_ms: durationMs,
    })

    this.shortTerm.append({
      role: 'assistant',
      content: response.content,
      source: `${response.provider}/${response.model}`,
      reasoning_content: response.reasoningContent,
      stop_reason: response.stopReason,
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

    const hadToolCalls = response.toolCalls.length > 0
    if (hadToolCalls) {
      this.consecutiveNoToolResponses = 0
      // Tools that hand several calls to one waiter flush after the last one.
      this.tools.prepareBatch(
        response.toolCalls.map((tc) => ({ name: tc.name, arguments: tc.arguments })),
      )
      for (const tc of response.toolCalls) {
        this.interactionLog?.logToolCall(
          tc.id,
          tc.name,
          tc.arguments,
          this.tools.activityKindFor(tc.name),
        )
        let resultContent: string
        let resultBlocks: ContentBlock[] | undefined
        let isError: boolean
        let recalledMemoryIds: string[] | undefined
        this._activeToolCallId = tc.id
        try {
          if ('__parse_error__' in tc.arguments) {
            resultContent = tr('loop.tool_parse_error', {
              error: String(tc.arguments['__parse_error__']),
            })
            isError = true
          } else {
            const disabledReason = this.prefixSession?.resolveDisabledTool(tc.name) ?? null
            if (disabledReason !== null) {
              resultContent = disabledReason
              isError = true
            } else {
              const result = await this.tools.invoke(tc.id, tc.name, tc.arguments, { signal })
              resultContent = result.content
              resultBlocks = result.content_blocks
              isError = result.is_error
              recalledMemoryIds = result.recalled_memory_ids
            }
          }
        } catch (err) {
          this.onActivityInterruptedCallback?.({ kind: 'tool_call', id: tc.id, name: tc.name })
          throw err
        } finally {
          if (this._activeToolCallId === tc.id) {
            this._activeToolCallId = null
          }
        }
        this.interactionLog?.logToolResult(tc.id, tc.name, resultContent, isError)
        log.debug(`Tool ${tc.name}: ${resultContent.slice(0, 80)}`)
        this.usageStats?.recordToolCall({ toolName: tc.name, isError, scope: 'main' })
        if (tc.name === 'get_skill') {
          const skillName = String(tc.arguments['name'] ?? tc.arguments['skill_name'] ?? '').trim()
          if (skillName) {
            this.usageStats?.recordSkillLoad({
              skillName,
              mode: 'explicit',
              isError,
              scope: 'main',
            })
          }
        }
        this.shortTerm.append({
          role: 'tool',
          tool_call_id: tc.id,
          content: resultBlocks ?? resultContent,
          source: 'tool',
          // Memories this tool brought in are not recalled a second time.
          ...(recalledMemoryIds && recalledMemoryIds.length > 0
            ? { recalled_memory_ids: recalledMemoryIds }
            : {}),
        })
      }
      const recallQuery = response.reasoningContent || response.content
      await this.autoRecall(recallQuery, signal)
    } else if (enforceToolRequired && toolDefs.length > 0) {
      this.consecutiveNoToolResponses += 1
      this.shortTerm.append({
        role: 'user',
        content: tr('loop.tool_required'),
        source: 'system_reminder',
      })
      log.warn('Model returned no tool call; injected an immediate correction')
    }

    // A successful retry catches up the reminder that was held while the
    // model was failing. If the failed first attempt had already appended
    // one, it is still in context: just restart the interval from this
    // successful cycle so the same reminder is not appended twice.
    if (this.taskReminderRetryHold) {
      if (this.taskReminderInjectedSinceSuccess) {
        this.lastTaskReminderCycle = this.state.cycle_count
        this.lastTaskReminderTimeMs = Date.now()
      } else {
        this.taskReminder()
      }
    }
    this.taskReminderRetryHold = false
    this.taskReminderInjectedSinceSuccess = false
    this.state.cycle_count += 1

    const observedInputTokens = response.usage['input_tokens'] ?? 0
    this.maybeScheduleCompression(observedInputTokens, systemPrompt)

    if (this._subconscious) {
      await this._subconscious.notifyCycleComplete(
        this.state.cycle_count,
        [...this.shortTerm.all()],
        response.toolCalls.length,
      )
    } else if (
      this.subconsciousIntervalCycles > 0 &&
      this.state.cycle_count % this.subconsciousIntervalCycles === 0
    ) {
      void this.runSubconsciousExtraction()
    }

    let shouldRest = false
    if (!hadToolCalls) {
      if (this.consecutiveNoToolResponses >= MAX_CONSECUTIVE_NO_TOOL_RESPONSES) {
        log.warn('Model returned no tool call after 5 consecutive corrections; entering rest')
        this.consecutiveNoToolResponses = 0
        shouldRest = true
      } else if (batch.length === 0) {
        shouldRest = true
      }
    }

    this.syncModelState()

    return {
      content: response.content,
      hadToolCalls,
      shouldRest,
    }
  }

  private maybeScheduleCompression(observedInputTokens: number, systemPrompt: string): void {
    if (this.compressPromise !== null) return
    if (Date.now() < this.compressRetryAtMs) return
    if (this.shortTerm.compressionInProgress) return
    if (!this.shortTerm.compressionBudgetReached(observedInputTokens)) return

    // The preview is the exact slice the pass will compress and the one the
    // subconscious gets to see. Selecting it here and not re-selecting later
    // means messages that arrive in between stay in the tail instead of being
    // swept into the summary before the agent has answered them.
    const preview = this.shortTerm.compressPreview()
    if (preview.length === 0) {
      log.warn('Context compression budget reached, but no complete message slice is compressible')
      return
    }

    const fullSnapshot = [...this.shortTerm.all()]
    const usage = createCompressionUsage()
    const startedAt = Date.now()
    this.compressPromise = (async () => {
      try {
        if (this._subconscious) {
          await this._subconscious.notifyPreCompress(preview, fullSnapshot)
        }
        const compressed = await this.shortTerm.compressMessages(this.brain, {
          expectedSlice: preview,
          trigger: 'automatic',
          // The agent's own prompt turns the leaf into a first-person memory.
          agentSystemPrompt: systemPrompt,
          usage,
        })
        if (compressed > 0) {
          const source = observedInputTokens > 0 ? 'provider' : 'estimated'
          log.info(
            `Context compression budget reached (${source}); compressed ${compressed} message(s)`,
          )
          const durationMs = Date.now() - startedAt
          const usageFields = compressionUsageFields(usage)
          this.interactionLog?.logMemoryCompression({
            trigger: 'automatic',
            mode: 'incremental',
            storage: this.shortTerm.treeEnabled ? 'tree' : 'legacy',
            messages_compressed: compressed,
            duration_ms: durationMs,
            ...usageFields,
          })
          this.usageStats?.recordCompression({
            trigger: 'automatic',
            messagesCompressed: compressed,
            durationMs,
            summaryCalls: usageFields.summary_calls,
            summaryInputTokens: usageFields.summary_input_tokens,
            summaryOutputTokens: usageFields.summary_output_tokens,
            summaryReasoningTokens: usageFields.summary_reasoning_tokens,
            summaryCachedTokens: usageFields.summary_cached_tokens,
          })
        }
      } catch (err) {
        // A failed summary leaves short-term memory untouched; retry later.
        if (err instanceof ModelCallSuspendedError) {
          log.info(tr('loop.compression_paused'))
          return
        }
        this.compressRetryAtMs = Date.now() + COMPRESSION_RETRY_COOLDOWN_MS
        // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
        log.warn(
          tr('loop.compression_failed', {
            seconds: COMPRESSION_RETRY_COOLDOWN_MS / 1000,
            error: '',
          }),
          err,
        )
      } finally {
        this.compressPromise = null
      }
    })()
  }

  private async runSubconsciousExtraction(): Promise<void> {
    const recent = this.shortTerm.all().slice(-12)
    if (recent.length === 0) return
    const text = recent
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map(
        (m) =>
          `[${m.role}] ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`,
      )
      .join('\n')
      .slice(0, 4000)
    if (!text.trim()) return
    try {
      await this.memory.write(text, { infer: true, category: 'subconscious' })
    } catch {
      // background subconscious extraction never fails the main loop
    }
  }

  private trackPendingReplyParticipant(
    participantId: string,
    conversationId: string | null,
    source: string,
  ): PendingReplyParticipant {
    const pid = participantId.trim()
    const existing = this.pendingReplyParticipants.get(pid)
    if (existing) {
      if (conversationId) existing.conversation_id = conversationId
      if (source) existing.source = source
      return existing
    }
    const created: PendingReplyParticipant = {
      participant_id: pid,
      conversation_id: conversationId,
      source,
      lastNotifiedCategory: null,
      lastNotifiedReset: false,
      lastNotifiedAtMs: 0,
    }
    this.pendingReplyParticipants.set(pid, created)
    return created
  }

  private formatUserErrorNotice(
    category: CycleErrorCategory,
    contextReset: boolean,
    errorCount?: number,
  ): string {
    if (contextReset) {
      if (category === 'context_overflow') {
        return tr('loop.user_error_overflow_reset')
      }
      return tr('loop.user_error_context_reset', { count: errorCount ?? MAX_CONTEXT_ERRORS })
    }
    switch (category) {
      case 'transient':
        return tr('loop.user_error_transient')
      case 'auth':
        return tr('loop.user_error_auth')
      case 'quota':
        return tr('loop.user_error_quota')
      case 'config':
        return tr('loop.user_error_config')
      case 'context_overflow':
        return tr('loop.user_error_overflow')
      case 'invalid_request':
      case 'unknown':
        return tr('loop.user_error_request')
    }
  }

  private async notifyParticipantOfError(
    participant: PendingReplyParticipant,
    category: CycleErrorCategory,
    contextReset: boolean,
    errorCount?: number,
  ): Promise<void> {
    if (!this.onUserErrorNoticeCallback) return
    const now = Date.now()
    const sameEpisode =
      participant.lastNotifiedCategory === category &&
      participant.lastNotifiedReset === contextReset &&
      now - participant.lastNotifiedAtMs < USER_ERROR_NOTICE_COOLDOWN_MS
    if (sameEpisode) return

    participant.lastNotifiedCategory = category
    participant.lastNotifiedReset = contextReset
    participant.lastNotifiedAtMs = now

    const message = this.formatUserErrorNotice(category, contextReset, errorCount)
    try {
      await this.onUserErrorNoticeCallback({
        participant_id: participant.participant_id,
        conversation_id: participant.conversation_id,
        category,
        message,
        context_reset: contextReset,
      })
    } catch (err) {
      log.warn(`Failed to send error notice to participant=${participant.participant_id}:`, err)
    }
  }

  private async notifyPendingParticipants(
    category: CycleErrorCategory,
    contextReset: boolean,
    errorCount?: number,
  ): Promise<void> {
    if (!this.onUserErrorNoticeCallback || this.pendingReplyParticipants.size === 0) return
    const targets = [...this.pendingReplyParticipants.values()]
    await Promise.allSettled(
      targets.map((participant) =>
        this.notifyParticipantOfError(participant, category, contextReset, errorCount),
      ),
    )
  }

  private resetErrorCounters(): void {
    this.transientErrors = 0
    this.configErrors = 0
    this.contextErrors = 0
    this.overflowRecoveryAttempts = 0
  }

  private clearErrorState(): void {
    this.resetErrorCounters()
    this.state.error_state = null
  }

  private recordErrorState(
    classified: ClassifiedCycleError,
    consecutiveCount: number,
    backoffSeconds: number,
    recoveryAction: ErrorRecoveryAction,
  ): void {
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const prev = this.state.error_state
    const firstOccurredAt =
      prev && prev.category === classified.category ? prev.first_occurred_at : nowIso
    this.state.error_state = {
      category: classified.category,
      message: classified.summary,
      provider: classified.provider ?? (this.brain.currentProvider || null),
      model: classified.model ?? (this.brain.currentModel || null),
      status_code: classified.statusCode,
      consecutive_count: consecutiveCount,
      first_occurred_at: firstOccurredAt,
      last_occurred_at: nowIso,
      next_retry_at:
        backoffSeconds > 0 ? new Date(nowMs + backoffSeconds * 1000).toISOString() : null,
      backoff_seconds: backoffSeconds,
      recovery_action: recoveryAction,
    }
  }

  private wakeErrorBackoff(resetCounters: boolean): void {
    if (resetCounters) {
      this.resetErrorCounters()
      if (this.state.error_state) {
        this.state.error_state.next_retry_at = null
      }
    }
    for (const resolve of [...this.errorBackoffResolvers]) {
      this.errorBackoffResolvers.delete(resolve)
      resolve()
    }
  }

  private async waitErrorBackoff(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted || this.state.paused) return
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.errorBackoffResolvers.delete(finish)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.errorBackoffResolvers.add(finish)
      signal.addEventListener('abort', finish, { once: true })
    })
    if (this.state.error_state) {
      this.state.error_state.next_retry_at = null
    }
  }

  private async tryEmergencyCompression(classified: ClassifiedCycleError): Promise<boolean> {
    if (this.compressPromise) {
      const genBefore = this.shortTerm.compressGeneration
      await this.compressPromise.catch(() => {})
      if (this.shortTerm.compressGeneration > genBefore) {
        log.info('Background context compression completed during overflow recovery; retrying')
        return true
      }
    }
    if (this.overflowRecoveryAttempts >= MAX_OVERFLOW_COMPRESSION_ATTEMPTS) {
      return false
    }
    if (this.shortTerm.all().length === 0) {
      return false
    }
    this.overflowRecoveryAttempts += 1
    this.recordErrorState(classified, this.overflowRecoveryAttempts, 0, 'compressing')
    const systemPrompt =
      this.prefixSession?.currentFrozenSystemPrompt() ?? this.systemPromptBuilder?.build() ?? ''
    try {
      let compressed = await this.shortTerm.compressMessages(this.brain, {
        trigger: 'automatic',
        proportional: true,
        agentSystemPrompt: systemPrompt,
      })
      if (compressed === 0 && this.shortTerm.all().length > 1) {
        compressed = await this.shortTerm.compressMessages(this.brain, {
          trigger: 'automatic',
          keepTailCount: 1,
          agentSystemPrompt: systemPrompt,
        })
      }
      if (compressed > 0) {
        log.info(
          `Emergency context compression freed ${compressed} message(s) after overflow; retrying`,
        )
        return true
      }
    } catch (compressErr) {
      if (compressErr instanceof ModelCallSuspendedError) {
        throw compressErr
      }
      log.warn('Emergency context compression failed:', compressErr)
    }
    return false
  }

  private async performEmergencyContextReset(
    classified: ClassifiedCycleError,
    errorCount: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.shortTerm.hasSubstantiveContent()) {
      // Short-term memory has already been cleared (only recovery/tick notices remain).
      // Never write empty duplicate backups in a loop; fall back to long probing backoff.
      this.configErrors += 1
      this.contextErrors = 0
      this.overflowRecoveryAttempts = 0
      const backoffSeconds = Math.min(15 * 2 ** (this.configErrors - 1), MAX_CONFIG_BACKOFF_SECONDS)
      log.warn(
        `Skipping duplicate emergency backup because short-term memory has no substantive content; retrying in ${backoffSeconds}s`,
      )
      this.recordErrorState(classified, errorCount, backoffSeconds, 'long_backoff')
      await this.notifyPendingParticipants(classified.category, false, errorCount)
      await this.waitErrorBackoff(backoffSeconds * 1000, signal)
      return
    }

    let backupStatus: string
    if (this.backupDir) {
      const backupPath = path.join(
        this.backupDir,
        `emergency_backup_${backupTimestamp(new Date())}.json`,
      )
      try {
        this.shortTerm.saveBackup(backupPath)
        log.warn(`Emergency backup saved to ${backupPath}`)
        backupStatus = tr('loop.backup_created', { path: backupPath })
      } catch (backupErr) {
        log.error('Failed to save emergency backup:', backupErr)
        backupStatus = tr('loop.backup_failed', {
          path: backupPath,
          error: backupErr instanceof Error ? backupErr.message : String(backupErr),
        })
      }
    } else {
      backupStatus = tr('loop.backup_unconfigured')
    }

    this.shortTerm.resetForRecovery()
    // The reset removed the reminder from the context; let the first
    // successful retry deliver a fresh one instead of treating it as already
    // injected.
    this.taskReminderInjectedSinceSuccess = false
    this.shortTerm.append({
      role: 'user',
      source: 'system_recovery',
      content: tr('loop.recovery', {
        count: errorCount,
        backup: backupStatus,
        error: classified.summary,
      }),
    })
    this.contextErrors = 0
    this.overflowRecoveryAttempts = 0
    this.recordErrorState(classified, errorCount, RECOVERY_COOLDOWN_SECONDS, 'context_reset')
    await this.notifyPendingParticipants(classified.category, true, errorCount)
    this.pendingReplyParticipants.clear()
    await this.waitErrorBackoff(RECOVERY_COOLDOWN_SECONDS * 1000, signal)
  }

  private async handleCycleError(err: unknown, signal: AbortSignal): Promise<void> {
    const classified = classifyCycleError(err)

    if (classified.category === 'transient') {
      this.transientErrors += 1
      this.configErrors = 0
      this.contextErrors = 0
      this.overflowRecoveryAttempts = 0
      const expSeconds = Math.min(2 ** this.transientErrors, MAX_TRANSIENT_BACKOFF_SECONDS)
      const backoffSeconds =
        classified.retryAfterMs !== null
          ? Math.min(
              Math.max(expSeconds, Math.ceil(classified.retryAfterMs / 1000)),
              MAX_CONFIG_BACKOFF_SECONDS,
            )
          : expSeconds
      log.warn(
        `Transient error in cycle (${this.transientErrors}), preserving context and retrying in ${backoffSeconds}s:`,
        err,
      )
      this.recordErrorState(classified, this.transientErrors, backoffSeconds, 'retrying')
      await this.notifyPendingParticipants('transient', false)
      await this.waitErrorBackoff(backoffSeconds * 1000, signal)
      return
    }

    if (
      classified.category === 'auth' ||
      classified.category === 'quota' ||
      classified.category === 'config'
    ) {
      this.configErrors += 1
      this.transientErrors = 0
      this.contextErrors = 0
      this.overflowRecoveryAttempts = 0
      const backoffSeconds = Math.min(15 * 2 ** (this.configErrors - 1), MAX_CONFIG_BACKOFF_SECONDS)
      log.error(
        `Model ${classified.category} error in cycle (${this.configErrors}), preserving context and probing again in ${backoffSeconds}s:`,
        err,
      )
      this.recordErrorState(classified, this.configErrors, backoffSeconds, 'long_backoff')
      await this.notifyPendingParticipants(classified.category, false)
      await this.waitErrorBackoff(backoffSeconds * 1000, signal)
      return
    }

    if (classified.category === 'context_overflow') {
      this.transientErrors = 0
      this.configErrors = 0
      this.contextErrors = 0
      log.warn(
        `Context overflow in cycle (compression attempt ${this.overflowRecoveryAttempts + 1}/${MAX_OVERFLOW_COMPRESSION_ATTEMPTS}):`,
        err,
      )
      const compressed = await this.tryEmergencyCompression(classified)
      if (compressed) {
        return
      }
      await this.performEmergencyContextReset(
        classified,
        Math.max(1, this.overflowRecoveryAttempts),
        signal,
      )
      return
    }

    // `invalid_request` or `unknown`: isolated counter; only reset context after repeated failures.
    this.contextErrors += 1
    this.transientErrors = 0
    this.configErrors = 0
    this.overflowRecoveryAttempts = 0
    log.error(
      `Unexpected error in cycle [${classified.category}] (${this.contextErrors}/${MAX_CONTEXT_ERRORS})`,
      err,
    )
    if (this.contextErrors >= MAX_CONTEXT_ERRORS) {
      await this.performEmergencyContextReset(classified, this.contextErrors, signal)
      return
    }
    const backoffSeconds = Math.min(
      2 ** (this.contextErrors - 1),
      MAX_CONTEXT_ERROR_BACKOFF_SECONDS,
    )
    this.recordErrorState(classified, this.contextErrors, backoffSeconds, 'retrying')
    await this.notifyPendingParticipants(classified.category, false)
    await this.waitErrorBackoff(backoffSeconds * 1000, signal)
  }

  private async pauseRest(signal: AbortSignal): Promise<void> {
    this.notifySleepEnter('idle', 'pause')
    let outcome: SleepExitOutcome = 'aborted'
    try {
      log.info('Agent paused by admin; waiting for resume')
      await new Promise<void>((resolve) => {
        if (!this.state.paused || signal.aborted) {
          resolve()
          return
        }
        const finish = () => {
          this.resumeResolvers.delete(finish)
          signal.removeEventListener('abort', finish)
          resolve()
        }
        this.resumeResolvers.add(finish)
        signal.addEventListener('abort', finish, { once: true })
      })
      outcome = signal.aborted ? 'aborted' : 'resumed'
    } finally {
      this.notifySleepExit('idle', outcome, 'pause')
    }
  }

  private async rest(signal: AbortSignal): Promise<void> {
    this.notifySleepEnter('idle', 'rest')
    let outcome: SleepExitOutcome = 'aborted'
    try {
      if (this.state.passive_mode) {
        // Passive mode only wakes for a real external event. Notices queued
        // without a wake signal (context budget, start-up) wait for it.
        log.debug('Agent entering passive rest; waiting for an external event')
        await this.inboxWatcher.waitForSignal(signal)
        outcome = signal.aborted ? 'aborted' : 'woken'
        log.debug('Agent woke from passive rest after an external event')
      } else {
        const timeout = this.state.idle_sleep_seconds
        log.debug(`Agent entering rest for ${timeout}s`)
        const woken = await this.inboxWatcher.waitForMessage(timeout * 1000, signal)
        outcome = signal.aborted ? 'aborted' : woken ? 'woken' : 'timeout'
        log.debug(
          woken
            ? 'Agent woke from rest after an external event'
            : `Agent rest timed out after ${timeout}s`,
        )
      }
    } finally {
      this.notifySleepExit('idle', outcome, 'rest')
    }
  }

  /**
   * Registers a synchronous cleanup that belongs to this runtime's lifetime
   * (for example the SQLite mailbox and attention scheduler composed by the
   * server). Hooks run once when `close` is called, after short-term memory.
   */
  addCloseHook(hook: () => void): void {
    this.closeHooks.push(hook)
  }

  close(): void {
    this.unsubscribeBrainUsage?.()
    this.unsubscribeBrainUsage = null
    this.unsubscribeBrainModelChange?.()
    this.unsubscribeBrainModelChange = null
    this.unsubscribeTaskChanges?.()
    this.unsubscribeTaskChanges = null
    this.unsubscribeContextReset?.()
    this.unsubscribeContextReset = null
    this.wakeErrorBackoff(false)
    this.inboxWatcher.stop()
    this.triggerEngine?.stop()
    if (this.loopAbort) {
      this.loopAbort.abort(new Error('AgentRuntime closed'))
      this.loopAbort = null
    }
    this.bubbles?.cancelAll()
    this.syncModelState()
    this.shortTerm.close()
    const hooks = this.closeHooks.splice(0)
    for (const hook of hooks) {
      try {
        hook()
      } catch (err) {
        log.warn('Runtime close hook failed:', err)
      }
    }
  }
}

/**
 * Local time as Python's `%Y%m%d_%H%M%S`, the stamp of an emergency backup
 * file name. The listing in the admin console reads both this and the ISO
 * form earlier TypeScript versions wrote.
 */
function backupTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  )
}

/** Privacy-safe task facts written to the interaction log with a reminder. */
function taskLogRecord(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    status: task.status,
    description: task.description,
    has_details: Boolean(task.details.trim()),
    created_at: task.created_at,
    updated_at: task.updated_at,
  }
}
