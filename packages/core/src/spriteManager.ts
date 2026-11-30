import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SupportedLocale, WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import {
  SHARED_MEMORY_OWNER,
  spriteMemoryOwner,
  type MemoryEngine,
  type ScopedMemoryEngine,
} from '@coworker/memory'
import { AgentRuntime } from './agent.js'
import type { MarkdownAssetLoader } from './assets.js'
import { Brain } from './brain.js'
import { BubbleManager } from './subconscious.js'
import { SubconsciousModeLoader } from './subconsciousMode.js'
import { SubconsciousScheduler } from './subconsciousScheduler.js'
import type { RunningBuildDescription } from './envSnapshot.js'
import { Identity } from './identity.js'
import { InteractionLogger } from './interactionLog.js'
import { getLogger } from './logger.js'
import {
  DEFAULT_MAX_ACTIVE_SPRITES,
  appendSpriteDirectChat,
  assertValidSpriteId,
  countSpriteDirectChat,
  ensureSpriteDirectoryLayout,
  generateSpriteId,
  isValidSpriteId,
  listSpriteManifests,
  makeSpriteManifest,
  normalizeSpriteManifest,
  normalizeSpriteName,
  readSpriteDirectChat,
  readSpriteManifest,
  resolveSpriteWorkspace,
  spriteAlarmsPath,
  spriteBubbleStateDir,
  spriteDirectory,
  spriteIdentityDir,
  spriteLogsDir,
  spriteNameProblem,
  SPRITE_NAME_MAX_LENGTH,
  spriteShortTermSnapshotPath,
  spriteTasksPath,
  spriteThinkingPath,
  writeSpriteManifest,
  type SpriteDirectChatMessage,
  type SpriteManifest,
} from './sprite.js'
import {
  SpritePromptTemplateError,
  SpriteSystemPromptBuilder,
  validateSpritePromptTemplate,
} from './spritePrompt.js'
import {
  ADMIN_DIRECT_PARTICIPANT_ID,
  createSpriteCommunicateAdapter,
  spriteParticipantId,
  type SpriteMessagingHost,
  type SpriteMessagingRegistry,
} from './spriteMessaging.js'
import type { BrowserSessionStore } from './tools/browserTools.js'
import { createAlarmTools, AlarmStore } from './tools/alarmTools.js'
import { createBubbleTools } from './tools/bubbleTools.js'
import { createFileTools } from './tools/builtin.js'
import { createCommunicateTools } from './tools/communicateTools.js'
import { createMemoryTools } from './tools/memoryTools.js'
import type { Tool } from './tools/registry.js'
import { ToolRegistry } from './tools/registry.js'
import { createSystemTools } from './tools/systemTools.js'
import { createTaskTools, TaskStore } from './taskStore.js'
import { UsageStatsStore } from './usageStats.js'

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
  browserSessions?: BrowserSessionStore | null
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
  interactionLogRotationBytes?: number
  /** Extra sprite tools; host-level power tools are still filtered out. */
  toolFactory?: SpriteToolFactory | null
  /** Main inbox and external channel bus used by each sprite's `communicate` tool. */
  messaging?: SpriteMessagingHost | null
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
  readonly runtime: AgentRuntime
  readonly memory: ScopedMemoryEngine
  readonly bubbles: BubbleManager
}

/** What the main line or a caretaker may change on an existing sprite. */
export interface SpriteUpdatePatch {
  name?: string
  nameMeaning?: string
  role?: string
  systemPromptOverlay?: string
  /** `''` returns the sprite to the default prompt layout. */
  promptTemplate?: string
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

function handleFor(entry: SpriteEntry): SpriteHandle {
  return {
    manifest: entry.manifest,
    directory: entry.directory,
    runtime: entry.runtime,
    memory: entry.memory,
    bubbles: entry.bubbles,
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
      throw new Error(
        tr('sprite.max_active', {
          max: this._maxActiveSprites,
          action,
        }),
      )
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
    if (!name) throw new Error(tr('sprite.name_required'))
    this.assertSpriteName(name)
    const promptTemplate = assertSpritePromptTemplate(options.promptTemplate)
    this.assertCapacity(tr('sprite.action_create'))

    const id = options.id?.trim()
      ? assertValidSpriteId(options.id)
      : generateSpriteId(name, (candidate) => this.idExists(candidate))
    if (this.idExists(id)) throw new Error(tr('sprite.already_exists', { id }))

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
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new Error(tr('sprite.not_found', { id }))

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
    } else if (name !== stored.name) {
      new Identity(spriteIdentityDir(this.dataDir, id)).update({ name })
    }
    return updated
  }

  private assertProviderAvailable(manifest: SpriteManifest): void {
    const provider = manifest.provider.trim()
    if (!provider) return
    if (!this.options.brain.getProvider(provider)) {
      throw new Error(tr('sprite.provider_unknown', { provider }))
    }
  }

  /**
   * Stops the sprite loop, cancels its bubbles, saves the short-term snapshot,
   * marks the manifest archived, and releases every in-memory runtime object.
   * The sprite directory and its memory remain on disk.
   */
  async archive(spriteId: string): Promise<SpriteManifest> {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new Error(tr('sprite.not_found', { id }))
    if (stored.status === 'archived' && !entry) return stored

    if (entry) {
      await this.shutdownEntry(entry)
      this.entries.delete(id)
    }
    const now = new Date().toISOString()
    const archived = normalizeSpriteManifest({
      ...stored,
      status: 'archived',
      archived_at: now,
      updated_at: now,
    })
    writeSpriteManifest(this.dataDir, archived)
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
    if (!stored) throw new Error(tr('sprite.not_found', { id }))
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
    if (!stored) throw new Error(tr('sprite.not_found', { id }))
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
    }
    return updated
  }

  getRuntime(spriteId: string): AgentRuntime | null {
    return this.get(spriteId)?.runtime ?? null
  }

  /** Persisted local caretaker chat, oldest first. */
  directChat(spriteId: string, limit = 200): SpriteDirectChatMessage[] {
    const id = assertValidSpriteId(spriteId)
    if (!this.getManifest(id)) throw new Error(tr('sprite.not_found', { id }))
    return readSpriteDirectChat(this.dataDir, id, limit)
  }

  /** Number of persisted direct-chat turns, available even after archival. */
  directMessageCount(spriteId: string): number {
    if (!isValidSpriteId(spriteId)) return 0
    return countSpriteDirectChat(this.dataDir, spriteId.trim())
  }

  /**
   * Human caretaker -> sprite on the local foreground channel. The message is
   * persisted first, then enqueued so a sleeping sprite wakes for it; an
   * archived sprite must be unarchived before it can receive new messages.
   */
  sendDirectMessage(
    spriteId: string,
    content: string,
    options: { conversationId?: string | null } = {},
  ): SpriteDirectChatMessage {
    const id = assertValidSpriteId(spriteId)
    const entry = this.entries.get(id)
    const stored = entry?.manifest ?? readSpriteManifest(this.dataDir, id)
    if (!stored) throw new Error(tr('sprite.not_found', { id }))
    if (stored.status === 'archived') {
      throw new Error(tr('sprite.messaging.archived', { sprite: spriteParticipantId(id) }))
    }
    if (!entry) {
      throw new Error(tr('sprite.messaging.not_loaded', { sprite: spriteParticipantId(id) }))
    }
    const text = String(content ?? '').trim()
    if (!text) throw new Error(tr('sprite.messaging.direct_message_required'))
    const message = appendSpriteDirectChat(this.dataDir, id, {
      role: 'caretaker',
      participant_id: ADMIN_DIRECT_PARTICIPANT_ID,
      content: text,
      conversation_id: options.conversationId ?? null,
    })
    entry.runtime.enqueue({
      sender_id: ADMIN_DIRECT_PARTICIPANT_ID,
      content: text,
      conversation_id: options.conversationId ?? null,
      source: 'admin_direct',
    })
    return message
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
  }

  private async shutdownEntry(entry: SpriteEntry): Promise<void> {
    try {
      await entry.runtime.stopLoop()
    } finally {
      entry.runtime.bubbles?.cancelAll()
      entry.runtime.syncModelState()
      entry.subconscious?.saveState()
      entry.runtime.close()
      entry.alarms.close()
      entry.tasks.close()
      entry.usageStats?.close()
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
    const communicateTools = this.options.messaging
      ? createCommunicateTools(
          createSpriteCommunicateAdapter({
            spriteId: manifest.id,
            registry: this.messagingRegistry(),
            host: this.options.messaging,
            dataDir: this.dataDir,
            getManifest: () => this.getManifest(manifest.id),
          }),
        )
      : []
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
        onModelSwitched: () => runtime.syncModelState(),
        onPreCompress: (compressing, fullSnapshot) =>
          runtime.subconscious?.notifyPreCompress(compressing, fullSnapshot) ?? Promise.resolve(),
      }),
      ...createMemoryTools(context.memory, {
        shortTerm: runtime.shortTerm,
        brain: context.brain,
        snapshotDir: path.join(context.directory, 'logs', 'memory', 'query-memory'),
      }),
      ...createAlarmTools(context.alarms),
      ...createTaskTools(context.tasks),
      ...createFileTools(context.workspaceRoot, { extraRoots: [context.directory] }),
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
        workspaceRoot: context.workspaceRoot,
        defaultThinking: () => manifest.thinking_effort !== null,
        usageStats: runtime.usageStats,
        browserSessions: this.options.browserSessions ?? null,
        imageMaxDimension: this.options.imageMaxDimension,
        codeHardTimeoutMs: this.options.codeHardTimeoutMs,
        // A sprite's bubbles report to the sprite, not to the main line.
        ownerAddress: spriteParticipantId(manifest.id),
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
    const alarms = new AlarmStore(spriteAlarmsPath(this.dataDir, id))
    const tasks = new TaskStore(spriteTasksPath(this.dataDir, id))
    const bubbles = new BubbleManager({
      maxConcurrent: this.options.bubbleMaxConcurrent ?? 10,
      stateDir: spriteBubbleStateDir(this.dataDir, id),
      logsDir: spriteLogsDir(this.dataDir, id),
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
    })
    const promptBuilder = new SpriteSystemPromptBuilder({
      manifest,
      hostName: this.options.hostName,
      identity,
      thinkingPath: spriteThinkingPath(this.dataDir, id),
      workspacePath,
      skills: this.options.skills,
      palaces: this.options.palaces,
      locale: this.options.locale,
      gitCommit: this.options.gitCommit,
      build: this.options.build,
    })
    const registry = new ToolRegistry(
      Object.fromEntries(
        [...SPRITE_FORBIDDEN_TOOLS].map((name) => [name, tr('sprite.tool_forbidden', { name })]),
      ),
    )
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: registry,
      systemPromptBuilder: promptBuilder,
      identityName: manifest.name,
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
      // A sprite's discipline is already in its prompt; a no-tool reply is a
      // valid end of turn and must not trigger repeated correction cycles.
      enforceToolRequired: false,
      alarms,
      tasks,
      bubbles,
      usageStats,
      interactionLog,
      // Pure event/alarm-driven: no idle tick unless the manifest opts in.
      tick: manifest.allow_tick,
      passiveMode: true,
      paused: false,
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
    const tools = new Map<string, Tool>()
    for (const tool of this.defaultTools(context)) {
      tools.set(tool.definition.name, tool)
    }
    if (this.options.toolFactory) {
      for (const tool of this.options.toolFactory(context)) {
        tools.set(tool.definition.name, tool)
      }
    }
    for (const tool of tools.values()) {
      if (SPRITE_FORBIDDEN_TOOLS.has(tool.definition.name)) continue
      if (registry.get(tool.definition.name)) continue
      registry.register(tool)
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
      browserSessions: this.options.browserSessions ?? null,
      imageMaxDimension: this.options.imageMaxDimension,
      codeHardTimeoutMs: this.options.codeHardTimeoutMs,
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
  }
}
