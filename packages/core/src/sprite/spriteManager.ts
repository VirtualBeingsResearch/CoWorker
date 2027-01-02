import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SupportedLocale, WireMessage } from '@coworker/contracts'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import { tr } from '@coworker/i18n'
import {
  SHARED_MEMORY_OWNER,
  spriteMemoryOwner,
  type MemoryEngine,
  type ScopedMemoryEngine,
} from '@coworker/memory'
import { AgentRuntime } from '../agent.js'
import type { AttentionControl } from '../attention/control.js'
import type { MarkdownAssetLoader } from '../runtime/assets.js'
import { Brain } from '../brain.js'
import { BubbleManager } from '../subconscious/subconscious.js'
import { SubconsciousModeLoader } from '../subconscious/subconsciousMode.js'
import { SubconsciousScheduler } from '../subconscious/subconsciousScheduler.js'
import type { RunningBuildDescription } from '../runtime/envSnapshot.js'
import { Identity } from '../context/identity.js'
import type { ResolvedPromptInstructionEntry } from '../context/systemPrompt.js'
import type { IncomingAttachment } from '../context/incomingContent.js'
import { InteractionLogger } from '../context/interactionLog.js'
import { getLogger } from '../logger.js'
import {
  DEFAULT_MAX_ACTIVE_SPRITES,
  assertValidSpriteId,
  bindingCovers,
  bindingsOverlap,
  describeSpriteConversation,
  ensureSpriteDirectoryLayout,
  generateSpriteId,
  isValidSpriteId,
  listSpriteManifests,
  makeSpriteManifest,
  normalizeSpriteManifest,
  normalizeSpriteName,
  readSpriteManifest,
  readSpriteWebChatParticipants,
  rememberSpriteWebChatParticipant,
  resolveSpriteWorkspace,
  spriteAlarmsPath,
  spriteBubbleStateDir,
  spriteDirectory,
  spriteIdentityDir,
  spriteLogsDir,
  spriteNameProblem,
  findSpriteBinding,
  SPRITE_NAME_MAX_LENGTH,
  spriteShortTermSnapshotPath,
  spriteTasksPath,
  spriteThinkingPath,
  writeSpriteManifest,
  type SpriteConversationRef,
  type SpriteManifest,
  type SpriteParticipantBinding,
  type SpriteStatus,
} from './sprite.js'
import { BubbleHandoffMatcher } from '../bubble/bubbleHandoff.js'
import type { BubbleStore } from '../bubble/bubble.js'
import {
  SpritePromptTemplateError,
  SpriteSystemPromptBuilder,
  validateSpritePromptTemplate,
} from './spritePrompt.js'
import {
  createSpriteCommunicateAdapter,
  MAIN_PARTICIPANT_ID,
  parseInternalAddress,
  spriteParticipantId,
  type SpriteMessagingHost,
  type SpriteMessagingRegistry,
  type SpriteWebChatReply,
} from './spriteMessaging.js'
import { createPersonaTools, type PersonStore } from '../context/persona.js'
import { createAlarmTools, AlarmStore } from '../tools/alarmTools.js'
import { createBubbleTools } from '../tools/bubbleTools.js'
import { createFileTools } from '../tools/builtin.js'
import type { ExternalCommunicateDispatch } from '../sprite/spriteMessaging.js'
import { createCommunicateTools } from '../tools/communicateTools.js'
import type { CommunicateDispatchRequest } from '../tools/communicateTools.js'
import { createMemoryTools } from '../tools/memoryTools.js'
import type { Tool, ToolScopeHandle, ToolScopeRegistry } from '../tools/registry.js'
import { ToolRegistry } from '../tools/registry.js'
import { createSystemTools } from '../tools/systemTools.js'
import { createVisionTools } from '../tools/visionTools.js'
import { createTaskTools, TaskStore } from '../runtime/taskStore.js'
import { UsageStatsStore } from '../runtime/usageStats.js'
import { CodeJobEventHub } from '../triggers/codeJobEvents.js'
import type { WebhookTriggerSource } from '../triggers/webhookSource.js'
import { createToolInvocationObserver } from '../tools/invocationObserver.js'

const log = getLogger('core.spriteManager')

/**
 * Tools a sprite may never use. They either control the host process or
 * create/manage other sprites, which only the main line and a human caretaker
 * may do. The names are hidden from the sprite registry and intercepted if a
 * later registration tries to bring one back.
 */
export const SPRITE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'restart_self',
  'sprite',
  'sprite_delete',
  'sprite_spawn',
  'sprite_sleep',
  'sprite_wake',
])

export interface SpriteToolContext {
  manifest: SpriteManifest
  directory: string
  runtime: AgentRuntime
  brain: Brain
  /** The sprite's owner-scoped long-term memory view. */
  memory: ScopedMemoryEngine
  alarms: AlarmStore
  tasks: TaskStore
  /** The sprite's own bubble store; results return to this sprite only. */
  bubbles: BubbleManager
  skills: MarkdownAssetLoader | null
  palaces: MarkdownAssetLoader | null
  workspaceRoot: string
}

/** Builds additional tools bound to one sprite. Forbidden host tools are filtered. */
export type SpriteToolFactory = (context: SpriteToolContext) => Tool[]

export interface SpriteManagerOptions {
  dataDir: string
  /** Host brain whose provider pool every sprite brain shares. */
  brain: Brain
  /** Host long-term memory engine; sprites receive scoped views of it. */
  memory: MemoryEngine
  /** Default working directory for sprites without their own `workspace_path`. */
  workspaceRoot?: string
  /** Global cap on loaded, non-archived sprites (default 5). */
  maxActiveSprites?: number
  /** Display name of the main line used in the partnership prompt. */
  hostName?: string
  locale?: SupportedLocale
  skills?: MarkdownAssetLoader | null
  palaces?: MarkdownAssetLoader | null
  /** Absolute skills directory used by the subconscious skill-anomaly probe. */
  skillsDir?: string | null
  /** Host mode loader; sprites with periodic subconscious disabled receive only `summarize`. */
  subconsciousModes?: SubconsciousModeLoader | null
  gitCommit?: string | null
  build?: RunningBuildDescription | null
  shortTermMaxTokens?: number
  compressRatio?: number
  treeEnabled?: boolean
  treeSpineCapFraction?: number
  treeMergeReachDepth?: number
  summaryBudgetRetries?: number
  summaryBudgetTolerance?: number
  autoRecallEnabled?: boolean
  autoRecallLimit?: number
  autoRecallRelevanceThreshold?: number
  contextBudgetWarnThreshold?: number
  maxToolRounds?: number
  bubbleMaxConcurrent?: number
  codeHardTimeoutMs?: number
  imageMaxDimension?: number
  /** Shared persona store; its tool is installed only when personas are enabled. */
  persons?: PersonStore | null
  interactionLogRotationBytes?: number
  /**
   * Shared tool-scope registry the sprite's tools attach through. Web, code,
   * and browser tools arrive from business plugins via scoped factories, and
   * closing the sprite's scope tears them down with the sprite.
   */
  toolScopes?: ToolScopeRegistry | null
  /** Extra sprite tools; host-level power tools are still filtered out. */
  toolFactory?: SpriteToolFactory | null
  /** Main inbox and external channel bus used by each sprite's `communicate` tool. */
  messaging?: SpriteMessagingHost | null
  /** Each sprite's own attention controller, resolved when it communicates. */
  getAttentionControl?: () => AttentionControl | null
  getExternalDispatch?: () => ExternalCommunicateDispatch | null
  /** Registers a newly loaded/created sprite runtime with attention delivery. */
  onRuntimeRegistered?: (handle: SpriteHandle) => void
  /** Releases attention delivery when a sprite is archived or the host stops. */
  onRuntimeUnregistered?: (spriteId: string) => void
  /**
   * The main line's bubble store. A conversation an active bubble owns cannot
   * be handed to a sprite until that bubble finishes or is cancelled.
   */
  bubbleStore?: BubbleStore | null
  /** Decides which participants are told when a conversation changes hands. */
  handoffMatcher?: BubbleHandoffMatcher
  /** Live channel metadata, threaded into sprite persona tools and matchers. */
  channelMeta?: ChannelMetadataQuery
  /** The channels' stable instructions, the same the main line's prompt carries. */
  channelInstructions?: () => string[]
  /** Structured `[CHANNELS]` entries with stable keys and labels for prefix diffing. */
  promptInstructionEntries?: () => readonly ResolvedPromptInstructionEntry[]
  /** Optional bounded barrier awaiting in-flight plugin host mutations before each turn. */
  waitForPluginSettled?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
  /** Start the passive event loop immediately; tests may turn this off. */
  startLoops?: boolean
}

export interface SpriteCreateOptions {
  /** Validated id; generated as `spr_<slug>` when omitted. */
  id?: string
  /**
   * The sprite's name, given the care a name for a living being deserves:
   * unique among the sprites and never the host's own name.
   */
  name: string
  /** What the name means; the sprite is told as part of its identity. */
  nameMeaning?: string
  role?: string
  systemPromptOverlay?: string
  /** The sprite's own system prompt template; empty for the default layout. */
  promptTemplate?: string
  provider?: string
  model?: string
  thinkingEffort?: string | null
  palaces?: string[]
  workspacePath?: string
  authorizedParticipants?: string[]
  /** Set by PR 9 when a bubble is promoted. */
  promotedFromBubbleId?: string | null
  allowTick?: boolean
  enablePeriodicSubconscious?: boolean
  /** Initial short-term messages, e.g. the promoted bubble's context. */
  seedContext?: WireMessage[]
  /** Initial `thinking.md` body; a localized starting framework by default. */
  seedThinking?: string
}

export interface SpriteHandle {
  readonly manifest: SpriteManifest
  readonly directory: string
  /** The sprite's resolved working directory, which its file triggers watch. */
  readonly workspacePath: string
  readonly runtime: AgentRuntime
  readonly memory: ScopedMemoryEngine
  readonly bubbles: BubbleManager
  readonly tasks: TaskStore
  readonly alarms: AlarmStore
  readonly usageStats: UsageStatsStore | null
  /** The sprite's own webhook receiver, so its tokens route to this runtime. */
  readonly webhookTriggerSource: WebhookTriggerSource | null
  readonly subconscious: SubconsciousScheduler | null
}

/** What the main line or a caretaker may change on an existing sprite. */
export interface SpriteUpdatePatch {
  name?: string
  nameMeaning?: string
  role?: string
  systemPromptOverlay?: string
  /** `''` returns the sprite to the default prompt layout. */
  promptTemplate?: string
  /** `''` inherits the main line's provider. */
  provider?: string
  /** `''` inherits the main line's model for the effective provider. */
  model?: string
  /** `null` inherits the main line's thinking effort. */
  thinkingEffort?: string | null
}

/** The effective model view of one sprite, whether or not its runtime is loaded. */
export interface SpriteModelSnapshot {
  manifest: SpriteManifest
  status: SpriteStatus
  provider: string
  model: string
  thinkingEffort: string | null
}

export interface SpriteModelUpdateResult extends SpriteModelSnapshot {
  activeChanged: boolean
}

export interface DeliverWebChatMessageOptions {
  senderId: string
  content: string
  conversationId?: string | null
  attachments?: IncomingAttachment[]
  raw?: Record<string, unknown>
}

/**
 * A refused sprite operation. `code` names the reason (an i18n key) and
 * `params` its values, so an API client can localize the message itself.
 */
export class SpriteError extends Error {
  constructor(
    readonly code: string,
    readonly params: Record<string, string> = {},
  ) {
    super(tr(code, params))
    this.name = 'SpriteError'
  }
}

interface SpriteEntry {
  manifest: SpriteManifest
  directory: string
  workspacePath: string
  runtime: AgentRuntime
  /** Tool scope binding the sprite's plugin-provided tools hang on. */
  toolScope: ToolScopeHandle | null
  brain: Brain
  memory: ScopedMemoryEngine
  bubbles: BubbleManager
  alarms: AlarmStore
  tasks: TaskStore
  interactionLog: InteractionLogger | null
  usageStats: UsageStatsStore | null
  promptBuilder: SpriteSystemPromptBuilder
  subconscious: SubconsciousScheduler | null
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const trimmed = String(value ?? '').trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/** A template as stored (`''` for the default layout), or a localized error. */
function assertSpritePromptTemplate(raw: string | undefined): string | undefined {
  if (raw === undefined || !raw.trim()) return raw === undefined ? undefined : ''
  try {
    return validateSpritePromptTemplate(raw)
  } catch (err) {
    if (err instanceof SpritePromptTemplateError) {
      throw new SpriteError('sprite.prompt_template_invalid', {
        code: err.code,
        variable: err.variable,
      })
    }
    throw err
  }
}

/** The participants a transfer may never name: host control, and every internal address. */
function isHostControlAddress(participantId: string): boolean {
  return participantId.trim().toLowerCase().endsWith(':control')
}

/** A transfer request as stored: trimmed participant, `null` for every conversation. */
function normalizeConversationRef(ref: SpriteConversationRef): SpriteConversationRef {
  const conversation = typeof ref.conversation_id === 'string' ? ref.conversation_id.trim() : ''
  return {
    participant_id: ref.participant_id.trim(),
    conversation_id: conversation || null,
  }
}

function handleFor(entry: SpriteEntry): SpriteHandle {
  return {
    manifest: entry.manifest,
    directory: entry.directory,
    workspacePath: entry.workspacePath,
    runtime: entry.runtime,
    memory: entry.memory,
    bubbles: entry.bubbles,
    tasks: entry.tasks,
    alarms: entry.alarms,
    usageStats: entry.usageStats,
    webhookTriggerSource: entry.runtime.webhookTriggerSource,
    subconscious: entry.subconscious,
  }
}

/**
 * Hosts several lightweight `AgentRuntime` instances in one process. Every
 * sprite owns its own brain clone, short-term snapshot, task board, alarms,
 * bubble store, logs, and long-term memory owner; the host provider pool,
 * long-term store, browser sessions, and skills/palaces loaders are shared.
 *
 * Sprites start in passive mode (`tick: manifest.allow_tick`, default false)
 * and only wake for an inbound event or one of their own alarms. Loading does
 * not make a model call, so an idle sprite costs no tokens.
 */
export class SpriteManager {
  private readonly dataDir: string
  private readonly options: SpriteManagerOptions
  private readonly workspaceRoot: string
  private readonly _maxActiveSprites: number
  private readonly entries = new Map<string, SpriteEntry>()
  /**
   * The latest inbound mode per `(spriteId, participantId)`: a direct Web Chat
   * turn or a handed-over conversation. It resolves the rare ambiguity when
   * one Web Chat identity both holds a handover and chats directly, and the
   * sprite omits `conversation_id` on its reply.
   */
  private readonly webChatModes = new Map<string, 'direct' | 'handover'>()

  constructor(options: SpriteManagerOptions) {
    this.options = options
    this.dataDir = path.resolve(options.dataDir)
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd())
    this._maxActiveSprites =
      typeof options.maxActiveSprites === 'number' &&
      Number.isFinite(options.maxActiveSprites) &&
      options.maxActiveSprites >= 1
        ? Math.trunc(options.maxActiveSprites)
        : DEFAULT_MAX_ACTIVE_SPRITES
  }

  get maxActiveSprites(): number {
    return this._maxActiveSprites
  }

  get spriteDataDir(): string {
    return path.join(this.dataDir, 'sprites')
  }

  get hostBrain(): Brain {
    return this.options.brain
  }

  get hostMemory(): MemoryEngine {
    return this.options.memory
  }

  private nonArchivedManifests(excludeId?: string): Map<string, SpriteManifest> {
    const manifests = new Map<string, SpriteManifest>()
    for (const manifest of listSpriteManifests(this.dataDir, (message, error) =>
      log.warn(message, error),
    )) {
      if (manifest.id === excludeId) continue
      if (manifest.status === 'archived') continue
      manifests.set(manifest.id, manifest)
    }
    for (const [id, entry] of this.entries) {
      if (id === excludeId) continue
      if (entry.manifest.status === 'archived') continue
      manifests.set(id, entry.manifest)
    }
    return manifests
  }

  private assertCapacity(action: string, excludeId?: string): void {
    if (this.nonArchivedManifests(excludeId).size >= this._maxActiveSprites) {
      throw new SpriteError('sprite.max_active', {
        max: String(this._maxActiveSprites),
        action,
      })
    }
  }

  /**
   * Scans the `sprites` directory for `manifest.json` files and restores every
   * sprite into a ready (passively sleeping) runtime. Nothing is sent to the
   * model here, and invalid manifests are reported and skipped.
   */
  loadAll(): SpriteManifest[] {
    const loaded: SpriteManifest[] = []
    const manifests = listSpriteManifests(this.dataDir, (message, error) =>
      log.warn(message, error),
    )
    for (const manifest of manifests) {
      if (manifest.status === 'archived') continue
      if (this.entries.has(manifest.id)) continue
      if (this.entries.size >= this._maxActiveSprites) {
        log.warn(tr('sprite.load_limit', { id: manifest.id, max: this._maxActiveSprites }))
        continue
      }
      try {
        const entry = this.instantiate(manifest)
        this.register(entry)
        loaded.push(entry.manifest)
        log.debug(`Sprite loaded: ${manifest.id}`)
      } catch (err) {
        log.error(
          tr('sprite.load_failed', {
            id: manifest.id,
            error: err instanceof Error ? err.message : String(err),
          }),
          err,
        )
      }
    }
    return loaded
  }

  /**
   * Creates the persistent directory, manifest, identity, thinking framework,
   * and runtime for a new sprite. `seedContext` becomes the initial short-term
   * memory so PR 9 can promote a bubble without losing its work.
   */
  create(options: SpriteCreateOptions): SpriteHandle {
    const name = normalizeSpriteName(options.name)
    if (!name) throw new SpriteError('sprite.name_required')
    this.assertSpriteName(name)
    const promptTemplate = assertSpritePromptTemplate(options.promptTemplate)
    this.assertCapacity(tr('sprite.action_create'))

    const id = options.id?.trim()
      ? assertValidSpriteId(options.id)
      : generateSpriteId(name, (candidate) => this.idExists(candidate))
    if (this.idExists(id)) throw new SpriteError('sprite.already_exists', { id })

    const directory = spriteDirectory(this.dataDir, id)
    ensureSpriteDirectoryLayout(directory)
    const workspacePath = resolveSpriteWorkspace(options.workspacePath ?? '', this.workspaceRoot)
    const manifest = makeSpriteManifest({
      id,
      name,
      name_meaning: normalizeSpriteName(options.nameMeaning ?? ''),
      role: options.role ?? '',
      system_prompt_overlay: options.systemPromptOverlay ?? '',
      prompt_template: promptTemplate ?? '',
      provider: options.provider ?? '',
      model: options.model ?? '',
      thinking_effort: options.thinkingEffort ?? null,
      palaces: uniqueStrings(options.palaces ?? []),
      workspace_path: workspacePath,
      authorized_participants: uniqueStrings(options.authorizedParticipants ?? []),
      promoted_from_bubble_id: options.promotedFromBubbleId ?? null,
      allow_tick: options.allowTick ?? false,
      enable_periodic_subconscious: options.enablePeriodicSubconscious ?? false,
    })
    this.assertProviderAvailable(manifest)

    const thinkingSeed = options.seedThinking?.trim() || tr('sprite.prompt.thinking_seed', { name })
    writeFileSync(spriteThinkingPath(this.dataDir, id), `${thinkingSeed.trim()}\n`, 'utf8')
    const identity = new Identity(spriteIdentityDir(this.dataDir, id))
    identity.update({ name: manifest.name })
    if (!existsSync(spriteTasksPath(this.dataDir, id))) {
      writeFileSync(spriteTasksPath(this.dataDir, id), '{\n  "tasks": []\n}\n', 'utf8')
    }
    if (!existsSync(spriteAlarmsPath(this.dataDir, id))) {
      writeFileSync(spriteAlarmsPath(this.dataDir, id), '[]\n', 'utf8')
    }
    writeSpriteManifest(this.dataDir, manifest)

    // The manifest and seed files stay on disk if instantiation fails, so a
    // later loadAll can retry; the failure still reaches the caller.
    const entry = this.instantiate(manifest, { seedContext: options.seedContext })
    this.register(entry)
    log.info(`Sprite created: ${manifest.id}`)
    return handleFor(entry)
  }

  private idExists(id: string): boolean {
    if (this.entries.has(id)) return true
    return existsSync(spriteDirectory(this.dataDir, id))
  }

  /**
   * A sprite's name is checked the way a name for a living being deserves:
   * it is never a sibling's name and never the host's own. `exceptId` is the
   * sprite being renamed, whose current name is not a collision with itself.
   */
  private assertSpriteName(name: string, exceptId?: string): void {
    const existingNames = this.list()
      .filter((manifest) => manifest.id !== exceptId)
      .map((manifest) => manifest.name)
    const problem = spriteNameProblem(name, {
      existingNames,
      hostName: this.options.hostName,
    })
    if (!problem) return
    switch (problem) {
      case 'empty':
        throw new SpriteError('sprite.name_required')
      case 'too_long':
        throw new SpriteError('sprite.name_too_long', {
          name,
          max: String(SPRITE_NAME_MAX_LENGTH),
        })
      case 'taken':
        throw new SpriteError('sprite.name_taken', { name, names: existingNames.join(', ') })
      case 'host':
        throw new SpriteError('sprite.name_is_host', { name })
      case 'reserved':
        throw new SpriteError('sprite.name_reserved', { name })
    }
  }

  /**
   * Changes what the main line or the caretaker may change on a sprite: its
   * name and what the name means, its role, and the two prompt texts. The new
   * prompt takes effect on the sprite's next turn.
   */
  update(spriteId: string, patch: SpriteUpdatePatch): SpriteManifest {
    const id = assertValidSpriteId(spriteId)
    let entry = this.entries.get(id)
    let stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })

    // Model fields follow the same rules as `updateModel`, so a single tool or
    // API call can change identity and model together without writing the
    // manifest twice with conflicting values.
    if (
      patch.provider !== undefined ||
      patch.model !== undefined ||
      patch.thinkingEffort !== undefined
    ) {
      this.updateModel(id, {
        provider: patch.provider,
        model: patch.model,
        thinkingEffort: patch.thinkingEffort,
      })
      entry = this.entries.get(id)
      stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id) ?? stored
    }

    const name =
      patch.name === undefined ? stored.name : normalizeSpriteName(patch.name) || stored.name
    if (name !== stored.name) this.assertSpriteName(name, id)
    const promptTemplate =
      patch.promptTemplate === undefined
        ? stored.prompt_template
        : (assertSpritePromptTemplate(patch.promptTemplate) ?? '')

    const now = new Date().toISOString()
    const updated = normalizeSpriteManifest({
      ...stored,
      name,
      name_meaning:
        patch.nameMeaning === undefined
          ? stored.name_meaning
          : normalizeSpriteName(patch.nameMeaning),
      role: patch.role ?? stored.role,
      system_prompt_overlay: patch.systemPromptOverlay ?? stored.system_prompt_overlay,
      prompt_template: promptTemplate,
      updated_at: now,
    })
    writeSpriteManifest(this.dataDir, updated)
    if (entry) {
      if (name !== stored.name) {
        new Identity(spriteIdentityDir(this.dataDir, id)).update({ name })
      }
      entry.manifest = updated
      entry.promptBuilder.setManifest(updated)
      entry.runtime.refreshSystemPrompt()
    } else if (name !== stored.name) {
      new Identity(spriteIdentityDir(this.dataDir, id)).update({ name })
    }
    return updated
  }

  /**
   * The effective provider/model a sprite would run with, using exactly the
   * inheritance rules of `createSpriteBrain`: an empty manifest field follows
   * the host, and an explicit model under the host provider defaults to the
   * host's active model.
   */
  private effectiveModel(manifest: SpriteManifest): {
    provider: string
    model: string
    thinkingEffort: string | null
  } {
    const host = this.options.brain
    const providerName = manifest.provider.trim() || host.currentProvider
    const provider = host.getProvider(providerName)
    const model =
      manifest.model.trim() ||
      (providerName === host.currentProvider ? host.currentModel : (provider?.defaultModel ?? ''))
    const thinkingEffort = manifest.thinking_effort ?? host.modelConfigSnapshot().thinking_effort
    return { provider: providerName, model, thinkingEffort }
  }

  /** The effective model of one sprite, plus whether its runtime is loaded. */
  modelSnapshot(spriteId: string): SpriteModelSnapshot | null {
    if (!isValidSpriteId(spriteId)) return null
    const id = spriteId.trim()
    const entry = this.entries.get(id)
    const manifest = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!manifest) return null
    const effective = this.effectiveModel(manifest)
    return {
      manifest,
      status: manifest.status,
      provider: effective.provider,
      model: effective.model,
      thinkingEffort: effective.thinkingEffort,
    }
  }

  /**
   * Changes a sprite's provider, model, and thinking effort. An empty
   * `provider` (and empty `model`) returns it to inheriting the main line; a
   * `null` thinking effort does the same for the effort. A loaded sprite's
   * brain is switched in place, and the switch aborts its in-flight,
   * interruptible model call exactly like the main line's model switch.
   */
  updateModel(
    spriteId: string,
    patch: { provider?: string; model?: string; thinkingEffort?: string | null },
  ): SpriteModelUpdateResult {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })

    const provider = patch.provider === undefined ? stored.provider : patch.provider.trim()
    this.assertProviderAvailable({ ...stored, provider })
    // Empty provider means "inherit the main line", and a changed provider
    // without a model returns to that provider's default rather than carrying
    // a model id over from another provider.
    const model =
      patch.model !== undefined
        ? patch.model.trim()
        : provider === '' || provider !== stored.provider
          ? ''
          : stored.model
    const thinkingEffort =
      patch.thinkingEffort === undefined
        ? stored.thinking_effort
        : patch.thinkingEffort === null || !patch.thinkingEffort.trim()
          ? null
          : patch.thinkingEffort.trim()

    const now = new Date().toISOString()
    const updated = normalizeSpriteManifest({
      ...stored,
      provider,
      model,
      thinking_effort: thinkingEffort,
      updated_at: now,
    })
    const effective = this.effectiveModel(updated)
    const activeChanged = entry
      ? entry.brain.currentProvider !== effective.provider ||
        entry.brain.currentModel !== effective.model
      : false

    // Switch before persisting: a provider that cannot serve the model leaves
    // both the loaded brain and manifest.json unchanged.
    if (entry) {
      if (activeChanged) entry.brain.switchModel(effective.provider, effective.model)
      entry.brain.updateModelConfig({ thinking_effort: effective.thinkingEffort })
      entry.runtime.state.current_provider = entry.brain.currentProvider
      entry.runtime.state.current_model = entry.brain.currentModel
    }
    writeSpriteManifest(this.dataDir, updated)
    if (entry) {
      entry.manifest = updated
      entry.promptBuilder.setManifest(updated)
    }
    return {
      manifest: updated,
      status: updated.status,
      provider: effective.provider,
      model: effective.model,
      thinkingEffort: effective.thinkingEffort,
      activeChanged,
    }
  }

  /**
   * Whether a direct Web Chat participant may receive a reply, and whether an
   * omitted `conversation_id` unambiguously means the direct thread. The
   * remembered participant list is local foreground state, separate from the
   * external IM allow-list.
   */
  webChatReplyFor(
    spriteId: string,
    participantId: string,
    conversationId?: string | null,
  ): SpriteWebChatReply {
    const participant = participantId.trim()
    if (!participant || isHostControlAddress(participant)) {
      return { allowed: false, directConversationId: null }
    }
    const manifest = this.getManifest(spriteId)
    if (!manifest || manifest.status === 'archived') {
      return { allowed: false, directConversationId: null }
    }
    if (!readSpriteWebChatParticipants(this.dataDir, manifest.id).includes(participant)) {
      return { allowed: false, directConversationId: null }
    }
    const key = this.webChatModeKey(manifest.id, participant)
    const mode = this.webChatModes.get(key)
    const conversation = typeof conversationId === 'string' ? conversationId.trim() : ''
    let ambiguous: boolean
    if (mode === 'direct') {
      ambiguous = false
    } else if (mode === 'handover') {
      ambiguous = true
    } else {
      // No inbound seen in this process (for example after a restart): a live
      // binding for the same participant makes an omitted conversation ambiguous.
      ambiguous = findSpriteBinding(manifest, participant, conversation || null) !== null
    }
    return {
      allowed: true,
      directConversationId: ambiguous ? null : spriteParticipantId(manifest.id),
    }
  }

  private webChatModeKey(spriteId: string, participantId: string): string {
    return `${spriteId}\u0000${participantId}`
  }

  /**
   * A direct Web Chat turn from a local participant. The participant is
   * persisted before the message is enqueued so a reply continues to work
   * after a restart, and the runtime wakes for it like an external inbound
   * message.
   */
  deliverWebChatMessage(
    spriteId: string,
    options: DeliverWebChatMessageOptions,
  ): { manifest: SpriteManifest; conversationId: string } {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })
    if (stored.status === 'archived') {
      throw new SpriteError('sprite.messaging.archived', { sprite: spriteParticipantId(id) })
    }
    if (!entry) {
      throw new SpriteError('sprite.messaging.not_loaded', { sprite: spriteParticipantId(id) })
    }
    const senderId = options.senderId.trim()
    if (!senderId || isHostControlAddress(senderId) || parseInternalAddress(senderId)) {
      throw new SpriteError('sprite.messaging.invalid_participant', { participant: senderId })
    }
    const conversationId = options.conversationId?.trim() || spriteParticipantId(id)
    rememberSpriteWebChatParticipant(this.dataDir, id, senderId)
    this.webChatModes.set(this.webChatModeKey(id, senderId), 'direct')
    entry.runtime.enqueue({
      sender_id: senderId,
      content: options.content,
      conversation_id: conversationId,
      source: 'web_chat',
      attachments: options.attachments,
      raw: options.raw,
    })
    this.options.messaging?.recordTraffic?.({
      direction: 'inbound',
      channel: 'stream',
      participant_id: senderId,
      status: 'received',
      source: 'web_chat',
      actor: spriteParticipantId(id),
      actor_name: stored.name,
    })
    return { manifest: stored, conversationId }
  }

  private assertProviderAvailable(manifest: SpriteManifest): void {
    const provider = manifest.provider.trim()
    if (!provider) return
    if (!this.options.brain.getProvider(provider)) {
      throw new SpriteError('sprite.provider_unknown', { provider })
    }
  }

  /**
   * Stops the sprite loop, cancels its bubbles, saves the short-term snapshot,
   * marks the manifest archived, and releases every in-memory runtime object.
   * The sprite directory and its memory remain on disk. Conversations the
   * sprite had taken over go back to the main line, and their participants
   * are told; waking the sprite again does not hand them back.
   */
  async archive(spriteId: string): Promise<SpriteManifest> {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })
    if (stored.status === 'archived' && !entry) return stored

    if (entry) {
      await this.shutdownEntry(entry)
      this.entries.delete(id)
    }
    const now = new Date().toISOString()
    const released = [...stored.bound_participants]
    const archived = normalizeSpriteManifest({
      ...stored,
      status: 'archived',
      archived_at: now,
      updated_at: now,
      bound_participants: [],
    })
    writeSpriteManifest(this.dataDir, archived)
    for (const binding of released) {
      await this.announceHandover(archived, binding, 'end')
    }
    log.info(`Sprite archived: ${id}`)
    return archived
  }

  /**
   * Re-reads the archived manifest and snapshot from disk and brings the
   * runtime back in passive mode. The global active-sprite cap is enforced.
   */
  unarchive(spriteId: string): SpriteHandle {
    const id = assertValidSpriteId(spriteId)
    const existing = this.entries.get(id)
    if (existing) return handleFor(existing)
    const stored = readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })
    this.assertCapacity(tr('sprite.action_unarchive'), id)
    this.assertProviderAvailable(stored)

    ensureSpriteDirectoryLayout(spriteDirectory(this.dataDir, id))
    const now = new Date().toISOString()
    const manifest = normalizeSpriteManifest({
      ...stored,
      status: 'active',
      archived_at: null,
      updated_at: now,
    })
    writeSpriteManifest(this.dataDir, manifest)
    const entry = this.instantiate(manifest)
    this.register(entry)
    log.info(`Sprite unarchived: ${id}`)
    return handleFor(entry)
  }

  /** Pauses every loaded sprite loop; a paused sprite consumes no tokens. */
  pauseAll(): number {
    let paused = 0
    for (const entry of this.entries.values()) {
      entry.runtime.pause()
      paused += 1
    }
    return paused
  }

  /** Resumes every loaded sprite loop without starting an idle cycle. */
  resumeAll(): number {
    let resumed = 0
    for (const entry of this.entries.values()) {
      entry.runtime.resume()
      resumed += 1
    }
    return resumed
  }

  /** Graceful shutdown for every loaded sprite; the manager becomes empty. */
  async stopAll(): Promise<void> {
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await this.shutdownEntry(entry)
        } catch (err) {
          log.warn(`Failed to stop sprite ${entry.manifest.id}:`, err)
        }
      }),
    )
  }

  get(spriteId: string): SpriteHandle | null {
    if (!isValidSpriteId(spriteId)) return null
    const entry = this.entries.get(spriteId.trim())
    return entry ? handleFor(entry) : null
  }

  /** One manifest, preferring the live entry and falling back to disk. */
  getManifest(spriteId: string): SpriteManifest | null {
    if (!isValidSpriteId(spriteId)) return null
    const id = spriteId.trim()
    return this.entries.get(id)?.manifest ?? readSpriteManifest(this.dataDir, id)
  }

  /** Registry view used by the internal `communicate` routing adapters. */
  messagingRegistry(): SpriteMessagingRegistry {
    return {
      list: () => this.listActive(),
      getManifest: (spriteId) => this.getManifest(spriteId),
      getRuntime: (spriteId) => this.getRuntime(spriteId),
    }
  }

  /**
   * Replaces a sprite's external allow-list on disk and, when the runtime is
   * loaded, refreshes its manifest and system prompt so the new authorization
   * takes effect on the next turn.
   */
  updateAuthorizedParticipants(spriteId: string, participants: readonly string[]): SpriteManifest {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })
    const now = new Date().toISOString()
    const updated = normalizeSpriteManifest({
      ...stored,
      authorized_participants: uniqueStrings(participants),
      updated_at: now,
    })
    writeSpriteManifest(this.dataDir, updated)
    if (entry) {
      entry.manifest = updated
      entry.promptBuilder.setManifest(updated)
      entry.runtime.refreshSystemPrompt()
    }
    return updated
  }

  /**
   * Builds the sprite's prompt sections and rendered preview even when the
   * sprite is archived and has no live runtime, so the template editor can
   * preview drafts without waking it first.
   */
  previewPrompt(spriteId: string): {
    content: string
    sections: ReturnType<SpriteSystemPromptBuilder['sectionPreviews']>
    activeTemplate: string
  } | null {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    if (entry) {
      return {
        content: entry.promptBuilder.build(),
        sections: entry.promptBuilder.sectionPreviews(),
        activeTemplate: entry.promptBuilder.activeTemplate,
      }
    }
    const manifest = this.getManifest(id)
    if (!manifest) return null
    const workspacePath = resolveSpriteWorkspace(manifest.workspace_path, this.workspaceRoot)
    const identity = new Identity(spriteIdentityDir(this.dataDir, id))
    identity.load({ silent: true, ensureDir: false })
    const builder = this.createPromptBuilder(manifest, identity, workspacePath)
    return {
      content: builder.build(),
      sections: builder.sectionPreviews(),
      activeTemplate: builder.activeTemplate,
    }
  }

  private createPromptBuilder(
    manifest: SpriteManifest,
    identity: Identity,
    workspacePath: string,
  ): SpriteSystemPromptBuilder {
    return new SpriteSystemPromptBuilder({
      manifest,
      hostName: this.options.hostName,
      identity,
      identityDirectory: spriteIdentityDir(this.dataDir, manifest.id),
      thinkingPath: spriteThinkingPath(this.dataDir, manifest.id),
      workspacePath,
      skills: this.options.skills,
      palaces: this.options.palaces,
      channelInstructions: this.options.channelInstructions,
      promptInstructionEntries: this.options.promptInstructionEntries,
      locale: this.options.locale,
      gitCommit: this.options.gitCommit,
      build: this.options.build,
    })
  }

  /**
   * The active sprite that a message to this participant (in this
   * conversation) belongs to, or `null`. The transfer checks keep any
   * conversation with at most one owner, so the first match is the only one.
   */
  findConversationOwner(
    participantId: string,
    conversationId?: string | null,
  ): SpriteManifest | null {
    const participant = participantId.trim()
    if (!participant) return null
    return (
      this.listActive().find((manifest) =>
        findSpriteBinding(manifest, participant, conversationId ?? undefined),
      ) ?? null
    )
  }

  /** The runtime of the sprite a message belongs to; `null` leaves it to the main line. */
  routeInbound(event: SpriteConversationRef): { runtime: AgentRuntime } | null {
    const owner = this.findConversationOwner(event.participant_id, event.conversation_id)
    const runtime = owner ? this.getRuntime(owner.id) : null
    if (owner) {
      // Remember which kind of conversation spoke last, so a direct reply that
      // omits `conversation_id` is not mistaken for a handover answer.
      this.webChatModes.set(this.webChatModeKey(owner.id, event.participant_id.trim()), 'handover')
    }
    return runtime ? { runtime } : null
  }

  /**
   * Hands a participant's conversation to a sprite: from now on its messages
   * reach the sprite directly, and the sprite may answer. The transfer is
   * refused while an active bubble or another sprite owns the conversation.
   * A `handoverNote` is told to the sprite at once, so it can start on what
   * the participant asked before the handover.
   */
  async transferParticipant(
    spriteId: string,
    ref: SpriteConversationRef,
    options: { handoverNote?: string; announce?: boolean } = {},
  ): Promise<SpriteManifest> {
    const id = assertValidSpriteId(spriteId)
    const requested = normalizeConversationRef(ref)
    if (!requested.participant_id) throw new SpriteError('sprite.transfer_participant_required')
    if (
      isHostControlAddress(requested.participant_id) ||
      parseInternalAddress(requested.participant_id)
    ) {
      throw new SpriteError('sprite.transfer_forbidden_address', {
        participant: requested.participant_id,
      })
    }
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })
    if (stored.status === 'archived') {
      throw new SpriteError('sprite.transfer_archived', { sprite: spriteParticipantId(id) })
    }

    // Already covered: nothing changes and the participant is not told twice.
    if (stored.bound_participants.some((binding) => bindingCovers(binding, requested))) {
      this.deliverHandoverNote(entry ?? null, requested, options.handoverNote)
      return stored
    }
    // A bubble that still owns the conversation has to finish or be cancelled
    // first. One that already reached its end no longer owns it, even while
    // its loop is still packing up.
    const bubble = (this.options.bubbleStore?.listActive() ?? []).find(
      (candidate) =>
        !candidate.isTerminal() &&
        candidate.participant_id === requested.participant_id &&
        (!requested.conversation_id ||
          !candidate.conversation_id ||
          candidate.conversation_id === requested.conversation_id),
    )
    if (bubble) {
      throw new SpriteError('sprite.transfer_bubble_owns', {
        participant: requested.participant_id,
        bubble: bubble.id,
      })
    }
    // Another sprite already owns it.
    for (const other of this.listActive()) {
      if (other.id === id) continue
      if (other.bound_participants.some((binding) => bindingsOverlap(binding, requested))) {
        throw new SpriteError('sprite.transfer_other_sprite', {
          participant: requested.participant_id,
          sprite: spriteParticipantId(other.id),
          name: other.name,
        })
      }
    }

    const binding: SpriteParticipantBinding = {
      participant_id: requested.participant_id,
      conversation_id: requested.conversation_id ?? null,
      bound_at: new Date().toISOString(),
    }
    const updated = normalizeSpriteManifest({
      ...stored,
      // A whole-participant binding subsumes the ones for single conversations.
      bound_participants: [
        ...stored.bound_participants.filter((item) => !bindingCovers(binding, item)),
        binding,
      ],
      updated_at: binding.bound_at,
    })
    writeSpriteManifest(this.dataDir, updated)
    if (entry) {
      entry.manifest = updated
      entry.promptBuilder.setManifest(updated)
      entry.runtime.refreshSystemPrompt()
    }
    log.info(`Sprite ${id} took over ${describeSpriteConversation(requested)}`)
    this.deliverHandoverNote(entry ?? null, requested, options.handoverNote)
    if (options.announce !== false) await this.announceHandover(updated, binding, 'start')
    return updated
  }

  /**
   * Takes a conversation back from a sprite: its messages reach the main line
   * again. With a `conversation_id` only that conversation is released; the
   * participant is told that the sprite is done, unless `announce` is false.
   */
  async releaseParticipant(
    spriteId: string,
    ref: SpriteConversationRef,
    options: { announce?: boolean } = {},
  ): Promise<SpriteManifest> {
    const id = assertValidSpriteId(spriteId)
    const requested = normalizeConversationRef(ref)
    if (!requested.participant_id) throw new SpriteError('sprite.transfer_participant_required')
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new SpriteError('sprite.not_found', { id })
    const released = stored.bound_participants.filter(
      (binding) =>
        binding.participant_id === requested.participant_id &&
        (!requested.conversation_id ||
          binding.conversation_id === requested.conversation_id ||
          binding.conversation_id === null),
    )
    if (released.length === 0) return stored
    const releasedIds = new Set(released)
    const updated = normalizeSpriteManifest({
      ...stored,
      bound_participants: stored.bound_participants.filter((binding) => !releasedIds.has(binding)),
      updated_at: new Date().toISOString(),
    })
    writeSpriteManifest(this.dataDir, updated)
    if (entry) {
      entry.manifest = updated
      entry.promptBuilder.setManifest(updated)
      entry.runtime.refreshSystemPrompt()
    }
    if (options.announce !== false) {
      for (const binding of released) await this.announceHandover(updated, binding, 'end')
    }
    return updated
  }

  /** Tells the sprite what the participant asked, when the main line passes it on. */
  private deliverHandoverNote(
    entry: SpriteEntry | null,
    ref: SpriteConversationRef,
    handoverNote?: string,
  ): void {
    const note = handoverNote?.trim()
    if (!entry || !note) return
    entry.runtime.enqueue({
      sender_id: MAIN_PARTICIPANT_ID,
      content: tr('sprite.handoff.note', {
        host: this.options.hostName?.trim() || tr('sprite.prompt.main_unnamed'),
        participant: ref.participant_id,
        note,
      }),
      conversation_id: ref.conversation_id ?? null,
      source: 'main',
    })
  }

  /**
   * Tells a participant that a conversation changed hands. While the person
   * is looking at a "thinking" placeholder it is reworded in place; a
   * participant matched by the handoff rules gets a short notice instead.
   * Failures are logged: the transfer itself stands.
   */
  private async announceHandover(
    manifest: SpriteManifest,
    binding: SpriteParticipantBinding,
    phase: 'start' | 'end',
  ): Promise<void> {
    const host = this.options.messaging
    if (!host) return
    const hostName = this.options.hostName?.trim() || tr('sprite.prompt.main_unnamed')
    const participant = binding.participant_id
    const metadata = {
      id: manifest.id,
      name: manifest.name,
      role: manifest.role,
      kind: 'handoff',
      phase,
    }
    try {
      if (phase === 'start' && host.setProgressHandler) {
        const thinking = tr('sprite.handoff.progress_thinking', { name: manifest.name })
        if (await host.setProgressHandler(participant, thinking)) return
      }
      if (phase === 'end') await host.setProgressHandler?.(participant, null)
      const matcher =
        this.options.handoffMatcher ??
        new BubbleHandoffMatcher({ channelMeta: this.options.channelMeta })
      if (!matcher.matches(participant)) return
      const request: CommunicateDispatchRequest = {
        participant_id: participant,
        conversation_id: binding.conversation_id,
        message:
          phase === 'start'
            ? tr('sprite.handoff.start', { host: hostName, name: manifest.name })
            : tr('sprite.handoff.end', { host: hostName, name: manifest.name }),
        ...(host.external.supportsMessageExtra(participant) ? { extra: { sprite: metadata } } : {}),
        actor: MAIN_PARTICIPANT_ID,
        ...(this.options.hostName?.trim() ? { actor_name: this.options.hostName.trim() } : {}),
      }
      await host.external.send(request)
    } catch (err) {
      log.warn(`handover-${phase} notice to ${participant} failed:`, err)
    }
  }

  getRuntime(spriteId: string): AgentRuntime | null {
    return this.get(spriteId)?.runtime ?? null
  }

  /** Every sprite manifest on disk, with loaded state taking precedence. */
  list(): SpriteManifest[] {
    const manifests = new Map<string, SpriteManifest>()
    for (const manifest of listSpriteManifests(this.dataDir, (message, error) =>
      log.warn(message, error),
    )) {
      manifests.set(manifest.id, manifest)
    }
    for (const [id, entry] of this.entries) manifests.set(id, entry.manifest)
    return [...manifests.values()].sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    )
  }

  /** Manifests whose runtime is loaded and not archived. */
  listActive(): SpriteManifest[] {
    return [...this.entries.values()]
      .filter((entry) => entry.manifest.status !== 'archived')
      .map((entry) => entry.manifest)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  }

  private register(entry: SpriteEntry): void {
    this.entries.set(entry.manifest.id, entry)
    if (this.options.startLoops !== false) entry.runtime.startLoop()
    try {
      this.options.onRuntimeRegistered?.(handleFor(entry))
    } catch (err) {
      log.warn(`Attention registration for sprite ${entry.manifest.id} failed:`, err)
    }
  }

  private async shutdownEntry(entry: SpriteEntry): Promise<void> {
    try {
      await entry.runtime.stopLoop()
    } finally {
      entry.runtime.bubbles?.cancelAll()
      // Releasing the sprite's tool scope stops its code jobs and closes the
      // browser sessions it opened, exactly once, via the plugin bindings.
      await entry.toolScope?.dispose()
      entry.runtime.syncModelState()
      entry.subconscious?.saveState()
      entry.runtime.close()
      entry.alarms.close()
      entry.tasks.close()
      entry.usageStats?.close()
      try {
        this.options.onRuntimeUnregistered?.(entry.manifest.id)
      } catch (err) {
        log.warn(`Attention unregistration for sprite ${entry.manifest.id} failed:`, err)
      }
    }
  }

  private createSpriteBrain(manifest: SpriteManifest): Brain {
    const host = this.options.brain
    const providerName = manifest.provider.trim() || host.currentProvider
    const provider = host.getProvider(providerName)
    const model =
      manifest.model.trim() ||
      (providerName === host.currentProvider ? host.currentModel : (provider?.defaultModel ?? ''))
    const brain = new Brain(providerName, model, {
      messageTimePrefix: host.messageTimePrefix,
    })
    for (const providerInstance of host.getProviders()) {
      brain.registerProvider(providerInstance)
    }
    brain.setMaxTokens(host.getMaxTokens())
    const snapshot = host.modelConfigSnapshot()
    brain.updateModelConfig({
      thinking_effort: manifest.thinking_effort ?? snapshot.thinking_effort,
      summary: { ...snapshot.summary },
      vision: { ...snapshot.vision },
    })
    brain.configureFallbacks(snapshot.fallbacks)
    brain.setMemoryExtractConfig(host.getMemoryExtractConfig())
    return brain
  }

  private palaceSharedTags(manifest: SpriteManifest): string[] {
    const palaces = this.options.palaces
    if (!palaces || manifest.palaces.length === 0) return []
    const byName = new Map(palaces.loadAll(this.options.locale).map((p) => [p.name, p]))
    const tags: string[] = []
    for (const name of manifest.palaces) {
      const palace = byName.get(name)
      if (palace) tags.push(...palace.memoryTags)
    }
    return uniqueStrings(tags)
  }

  private modeLoaderFor(manifest: SpriteManifest): SubconsciousModeLoader {
    const hostModes = this.options.subconsciousModes ?? null
    if (manifest.enable_periodic_subconscious) {
      return hostModes ?? new SubconsciousModeLoader(path.join(this.dataDir, 'subconscious'))
    }
    // Only the pre-compression summarize pass survives. The directory does not
    // exist on purpose: a reload cannot bring the periodic modes back.
    const loader = new SubconsciousModeLoader(
      path.join(spriteDirectory(this.dataDir, manifest.id), 'subconscious'),
      this.options.locale,
    )
    const summarize = hostModes?.get('summarize')
    if (summarize) loader.registerMode(summarize)
    return loader
  }

  private defaultTools(context: SpriteToolContext): Tool[] {
    const { runtime, manifest } = context
    let communicateTools: Tool[] = []
    if (this.options.messaging) {
      const spriteAdapter = createSpriteCommunicateAdapter({
        spriteId: manifest.id,
        registry: this.messagingRegistry(),
        host: this.options.messaging,
        dataDir: this.dataDir,
        workspaceRoot: context.workspaceRoot,
        getManifest: () => this.getManifest(manifest.id),
        getAttentionControl: this.options.getAttentionControl,
        getExternalDispatch: this.options.getExternalDispatch,
        // A bubble may open a conversation across runtimes, so a reply reaches
        // it wherever it lives: this sprite's own bubbles get their message
        // pinned as an owner instruction, everyone else's arrive as a peer
        // message.
        resolveBubble: (bubbleId) => {
          const own = context.bubbles.store.get(bubbleId)
          if (own) return { bubble: own, own: true }
          for (const entry of this.entries.values()) {
            if (entry.manifest.id === manifest.id) continue
            const foreign = entry.bubbles.store.get(bubbleId)
            if (foreign) return { bubble: foreign, own: false }
          }
          const mainBubble = this.options.bubbleStore?.get(bubbleId)
          if (mainBubble) return { bubble: mainBubble, own: false }
          return null
        },
        resolveWebChatReply: (participantId, conversationId) =>
          this.webChatReplyFor(manifest.id, participantId, conversationId),
      })
      runtime.setOnUserErrorNotice(async (notice) => {
        await spriteAdapter.send({
          participant_id: notice.participant_id,
          conversation_id: notice.conversation_id,
          message: notice.message,
        })
      })
      communicateTools = createCommunicateTools({
        ...spriteAdapter,
        send: async (req) => {
          const result = await spriteAdapter.send(req)
          runtime.markParticipantReplied(req.participant_id)
          return result
        },
      })
    }
    return [
      ...communicateTools,
      ...createSystemTools({
        brain: context.brain,
        shortTerm: runtime.shortTerm,
        state: runtime.state,
        inbox: runtime.inboxWatcher,
        skills: context.skills,
        passiveMode: true,
        onRestartRequested: () => {
          // `restart_self` is filtered out; keep the callback inert if a custom
          // tool factory reintroduces one.
        },
        onModelSwitched: (provider, model) => {
          runtime.syncModelState()
          // A sprite that switches its own model must keep manifest.json in
          // sync, so the next restart reloads the model it chose.
          try {
            this.updateModel(manifest.id, { provider, model })
          } catch (err) {
            log.warn(`Persisting model switch of sprite ${manifest.id} failed:`, err)
          }
        },
        onPreCompress: (compressing, fullSnapshot) =>
          runtime.subconscious?.notifyPreCompress(compressing, fullSnapshot) ?? Promise.resolve(),
        onSleepEnter: (sleepState) => runtime.notifySleepEnter(sleepState, 'sleep_tool'),
        onSleepExit: (sleepState, outcome) =>
          runtime.notifySleepExit(sleepState, outcome, 'sleep_tool'),
      }),
      ...(this.options.persons
        ? createPersonaTools(this.options.persons, this.options.channelMeta)
        : []),
      ...createMemoryTools(context.memory, {
        shortTerm: runtime.shortTerm,
        brain: context.brain,
        snapshotDir: path.join(context.directory, 'logs', 'memory', 'query-memory'),
      }),
      ...createAlarmTools(context.alarms, {
        engine: runtime.triggerEngine ?? undefined,
        workspaceRoot: context.workspaceRoot,
        allowOutsideWorkspace: true,
      }),
      ...createTaskTools(context.tasks),
      ...createFileTools(context.workspaceRoot, {
        allowOutsideWorkspace: true,
      }),
      ...createVisionTools({
        brain: context.brain,
        inbox: runtime.inboxWatcher,
        workspaceRoot: context.workspaceRoot,
        imageMaxDimension: this.options.imageMaxDimension,
      }),
      ...createBubbleTools({
        store: context.bubbles.store,
        shortTerm: runtime.shortTerm,
        parentBrain: context.brain,
        fullRegistry: runtime.tools,
        systemPromptBuilder: runtime.systemPromptBuilder!,
        inbox: runtime.inboxWatcher,
        logsDir: spriteLogsDir(this.dataDir, manifest.id),
        palaces: context.palaces,
        skills: context.skills,
        memory: context.memory,
        channelMeta: this.options.channelMeta,
        workspaceRoot: context.workspaceRoot,
        defaultThinking: () => manifest.thinking_effort !== null,
        usageStats: runtime.usageStats,
        toolScopes: this.options.toolScopes ?? null,
        imageMaxDimension: this.options.imageMaxDimension,
        codeHardTimeoutMs: this.options.codeHardTimeoutMs,
        // A sprite's bubbles report to the sprite, not to the main line.
        ownerAddress: spriteParticipantId(manifest.id),
        prefixSession: runtime.prefixSession,
        waitForPluginSettled: this.options.waitForPluginSettled,
      }),
    ]
  }

  private instantiate(
    manifest: SpriteManifest,
    seed: { seedContext?: WireMessage[] } = {},
  ): SpriteEntry {
    const id = manifest.id
    const directory = spriteDirectory(this.dataDir, id)
    ensureSpriteDirectoryLayout(directory)
    const workspacePath = resolveSpriteWorkspace(manifest.workspace_path, this.workspaceRoot)
    const spriteLogs = spriteLogsDir(this.dataDir, id)
    const alarms = new AlarmStore(spriteAlarmsPath(this.dataDir, id), {
      workspaceRoot: workspacePath,
      allowOutsideWorkspace: true,
      dataDir: this.dataDir,
      logsDirs: [spriteLogs],
    })
    const tasks = new TaskStore(spriteTasksPath(this.dataDir, id))
    const bubbles = new BubbleManager({
      maxConcurrent: this.options.bubbleMaxConcurrent ?? 10,
      stateDir: spriteBubbleStateDir(this.dataDir, id),
      logsDir: spriteLogs,
      workspaceRoot: workspacePath,
    })
    const interactionLog = new InteractionLogger(
      path.join(spriteLogsDir(this.dataDir, id), 'interactions.jsonl'),
      this.options.interactionLogRotationBytes,
    )
    const usageStats = new UsageStatsStore(
      path.join(spriteLogsDir(this.dataDir, id), 'usage_stats.json'),
    )
    const identity = new Identity(spriteIdentityDir(this.dataDir, id))
    identity.load()
    const brain = this.createSpriteBrain(manifest)
    const memory = this.options.memory.createScopedView({
      owner: spriteMemoryOwner(id),
      readableOwners: [SHARED_MEMORY_OWNER],
      sharedTags: this.palaceSharedTags(manifest),
      extractor: brain,
    })
    const promptBuilder = this.createPromptBuilder(manifest, identity, workspacePath)
    const registry = new ToolRegistry(
      Object.fromEntries(
        [...SPRITE_FORBIDDEN_TOOLS].map((name) => [name, tr('sprite.tool_forbidden', { name })]),
      ),
    )
    // The sprite's lifecycle triggers observe only the jobs its tool scope
    // publishes; bubbles create their own scopes, as they do on the main line.
    const codeJobs = new CodeJobEventHub()
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: registry,
      systemPromptBuilder: promptBuilder,
      identityName: manifest.name,
      channelMeta: this.options.channelMeta,
      shortTermDbPath: spriteShortTermSnapshotPath(this.dataDir, id),
      shortTermMaxTokens: this.options.shortTermMaxTokens,
      compressRatio: this.options.compressRatio,
      treeEnabled: this.options.treeEnabled,
      treeSpineCapFraction: this.options.treeSpineCapFraction,
      treeMergeReachDepth: this.options.treeMergeReachDepth,
      summaryBudgetRetries: this.options.summaryBudgetRetries,
      summaryBudgetTolerance: this.options.summaryBudgetTolerance,
      autoRecallEnabled: this.options.autoRecallEnabled ?? true,
      autoRecallLimit: this.options.autoRecallLimit ?? 5,
      autoRecallRelevanceThreshold: this.options.autoRecallRelevanceThreshold ?? 0.5,
      contextBudgetWarnThreshold: this.options.contextBudgetWarnThreshold,
      maxToolRounds: this.options.maxToolRounds,
      // A sprite works under the same tool protocol as the main line: text
      // alone reaches nobody. A reply without a tool call gets the same
      // correction, bounded by the main line's limit, instead of ending the
      // turn with the answer lost.
      enforceToolRequired: true,
      alarms,
      tasks,
      persons: this.options.persons ?? undefined,
      bubbles,
      usageStats,
      interactionLog,
      workspaceRoot: workspacePath,
      allowOutsideWorkspace: true,
      codeJobs,
      dataDir: this.dataDir,
      logsDirs: [spriteLogs],
      // Pure event/alarm-driven: no idle tick unless the manifest opts in.
      tick: manifest.allow_tick,
      passiveMode: true,
      paused: false,
      waitForPluginSettled: this.options.waitForPluginSettled,
      prefixScopeLabel: `sprite:${id}`,
    })
    const context: SpriteToolContext = {
      manifest,
      directory,
      runtime,
      brain,
      memory,
      alarms,
      tasks,
      bubbles,
      skills: this.options.skills ?? null,
      palaces: this.options.palaces ?? null,
      workspaceRoot: workspacePath,
    }
    // Register sprite core tools BEFORE opening the shared tool scope so
    // `scope.toolNames()` matches startup boot order (`loadAll()` before
    // `pluginHost.start()`) and core tools are always present before plugin
    // factories inspect the scope.
    for (const tool of this.defaultTools(context)) {
      if (SPRITE_FORBIDDEN_TOOLS.has(tool.definition.name)) continue
      if (registry.get(tool.definition.name)) continue
      registry.register(tool)
    }

    // Web, code, and browser tools arrive from business plugins through the
    // shared scope registry and die with this scope when the sprite unloads.
    const toolScope =
      this.options.toolScopes?.openScope(
        {
          kind: 'sprite',
          scopeId: spriteParticipantId(manifest.id),
          toolObserver: createToolInvocationObserver({ interactionLog, usageStats, scope: 'main' }),
          workspaceRoot: workspacePath,
          dataDir: this.dataDir,
          inbox: runtime.inboxWatcher,
          imageMaxDimension: this.options.imageMaxDimension,
          codeHardTimeoutMs: this.options.codeHardTimeoutMs,
          pythonCwd: workspacePath,
          codeJobDone: (snapshot) => codeJobs.publish(snapshot),
        },
        registry,
      ) ?? null

    try {
      if (this.options.toolFactory) {
        const extraTools = new Map<string, Tool>()
        for (const tool of this.options.toolFactory(context)) {
          extraTools.set(tool.definition.name, tool)
        }
        for (const tool of extraTools.values()) {
          if (SPRITE_FORBIDDEN_TOOLS.has(tool.definition.name)) continue
          if (registry.get(tool.definition.name)) continue
          registry.register(tool)
        }
      }

      const subconscious = new SubconsciousScheduler({
        bubbleStore: bubbles.store,
        brain,
        toolRegistry: registry,
        promptBuilder,
        inbox: runtime.inboxWatcher,
        logsDir: spriteLogsDir(this.dataDir, id),
        interactionLog,
        statePath: path.join(spriteLogsDir(this.dataDir, id), 'subconscious_state.json'),
        taskStore: tasks,
        palaces: this.options.palaces ?? null,
        memory,
        modeLoader: this.modeLoaderFor(manifest),
        skillsDir: this.options.skillsDir ?? null,
        thinking: true,
        summarizeBeforeCompress: true,
        workspaceRoot: workspacePath,
        usageStats,
        toolScopes: this.options.toolScopes ?? null,
        imageMaxDimension: this.options.imageMaxDimension,
        codeHardTimeoutMs: this.options.codeHardTimeoutMs,
        prefixSession: runtime.prefixSession,
        waitForPluginSettled: this.options.waitForPluginSettled,
        shortTermOptions: {
          maxTokens: this.options.shortTermMaxTokens,
          compressRatio: this.options.compressRatio,
          treeEnabled: this.options.treeEnabled,
          treeSpineCapFraction: this.options.treeSpineCapFraction,
          treeMergeReachDepth: this.options.treeMergeReachDepth,
          summaryBudgetRetries: this.options.summaryBudgetRetries,
          summaryBudgetTolerance: this.options.summaryBudgetTolerance,
        },
      })
      runtime.setSubconscious(subconscious)

      if (seed.seedContext && seed.seedContext.length > 0) {
        for (const message of seed.seedContext) {
          runtime.shortTerm.append({
            ...message,
            timestamp: message.timestamp ?? new Date().toISOString(),
          })
        }
      }
      // Write the initial (or restored) short-term snapshot and model state so
      // the layout is complete before the first event arrives.
      runtime.syncModelState()

      return {
        manifest,
        directory,
        workspacePath,
        runtime,
        toolScope,
        brain,
        memory,
        bubbles,
        alarms,
        tasks,
        interactionLog,
        usageStats,
        promptBuilder,
        subconscious,
      }
    } catch (err) {
      void toolScope?.dispose().catch((disposeErr) => {
        log.warn(`Sprite ${manifest.id} tool scope rollback failed:`, disposeErr)
      })
      throw err
    }
  }
}
