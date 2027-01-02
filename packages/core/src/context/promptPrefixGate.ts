import { createHash, randomUUID } from 'node:crypto'
import type { CapabilityDelta, CapabilityDeltaTool, WireMessage } from '@coworker/contracts'
import { tr, withLocale } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import type { PromptInstructionDelta } from '../pluginContracts.js'
import type { Tool, ToolDefinition, ToolRegistry } from '../tools/registry.js'
import { localizeToolDefinition } from '../tools/schema.js'
import type { ResolvedPromptInstructionEntry, SystemPromptBuilder } from './systemPrompt.js'

const log = getLogger('core.promptPrefixGate')

export type PrefixRefreshReason =
  'init' | 'compression' | 'clear' | 'recovery' | 'model_switch' | 'manual'

export interface PromptPrefixGateOptions {
  readonly promptBuilder: SystemPromptBuilder
  readonly tools: ToolRegistry
  /** Optional scope identifier for structured logs (e.g. `'main'` or `'sprite:spr_1'`). */
  readonly scopeLabel?: string
}

export interface PreparedTurnPrefix {
  readonly systemPrompt: string
  readonly toolDefs: ToolDefinition[]
  readonly epochId: string
  readonly toolsHash: string
  readonly promptHash: string
  /** Structured capability delta message to append to short-term memory, or `null`. */
  readonly deltaMessage: WireMessage | null
  /** Whether a fresh prefix epoch was initialized or refreshed on this turn. */
  readonly refreshed: boolean
}

export interface BubblePrefixSnapshotOptions {
  readonly scopedTools: ToolRegistry
  readonly hideIntercepted?: boolean
  readonly modelHasVision?: boolean
  /**
   * When `true` (newly spawned `full`-mode bubble), inherit parent's frozen
   * `systemPrompt`, frozen `toolDefs`, and parent `prefixEpochId` so turn 1
   * reuses parent's KV cache verbatim (including parent `capability_delta`
   * messages in `forked_context`).
   *
   * When `false` (resumed, `participant`, `fresh`, subconscious, or after
   * bubble-internal compression/model switch), mint an isolated fresh UUID
   * epoch from live state.
   */
  readonly inheritParentEpoch: boolean
}

export interface BubblePrefixSnapshot {
  readonly systemPrompt: string
  readonly toolDefs: ToolDefinition[]
  readonly prefixEpochId: string
  readonly toolsHash: string
  readonly promptHash: string
  readonly frozenToolNames: ReadonlySet<string>
  readonly disabledMessages: ReadonlyMap<string, () => string>
}

interface FrozenToolRecord {
  readonly name: string
  readonly definition: ToolDefinition
  readonly wireSpec: CapabilityDeltaTool
  readonly definitionHash: string
  readonly disabledMessage?: () => string
}

interface FrozenInstructionRecord {
  readonly key: string
  readonly pluginId: string
  readonly id: string
  readonly label: string
  readonly text: string
  readonly textHash: string
}

interface AnnouncedToolState {
  readonly available: boolean
  readonly definitionHash: string
  readonly runtimeState: string | null
  readonly hasStateHook: boolean
  readonly disabledMessage?: () => string
}

interface AnnouncedInstructionState {
  readonly active: boolean
  readonly pluginId: string
  readonly id: string
  readonly label: string
  readonly text: string
  readonly textHash: string
  readonly formatDeltaNotice?: (delta: PromptInstructionDelta) => string | null | undefined
}

interface LiveToolRecord {
  readonly tool: Tool
  readonly name: string
  readonly definition: ToolDefinition
  readonly wireSpec: CapabilityDeltaTool
  readonly definitionHash: string
  readonly hasStateHook: boolean
  readonly runtimeState: string | null
  readonly disabledMessage?: () => string
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const keys = Object.keys(value as Record<string, unknown>).sort((a, b) =>
      a === b ? 0 : a < b ? -1 : 1,
    )
    for (const key of keys) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) {
        out[key] = canonicalize(entry)
      }
    }
    return out
  }
  return value
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function cloneJson<T>(value: T): T {
  return structuredClone(value)
}

/** Strips internal host metadata (`activityKind`) while keeping 100% of model-visible schema. */
export function toWireToolSpec(def: ToolDefinition): CapabilityDeltaTool {
  return {
    name: def.name,
    description: def.description,
    parameters: cloneJson(def.parameters),
  }
}

/** Lossless compact JSON representation of a single tool definition for text fallback notices. */
export function formatCompactToolSchema(spec: CapabilityDeltaTool): string {
  return JSON.stringify({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
  })
}

function hashToolSpec(spec: CapabilityDeltaTool): string {
  return shortHash(canonicalJson(spec))
}

export function hashToolDefinitions(defs: readonly ToolDefinition[]): string {
  return shortHash(canonicalJson(defs.map((d) => toWireToolSpec(d))))
}

export function hashSystemPrompt(prompt: string): string {
  return shortHash(prompt)
}

function safeDescribeRuntimeState(tool: Tool): string | null {
  const fn = tool.prefixHooks?.describeRuntimeState
  if (typeof fn !== 'function') return null
  try {
    const raw = fn()
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  } catch (err) {
    log.warn(`Tool '${tool.definition.name}' prefixHooks.describeRuntimeState failed:`, err)
    return null
  }
}

function safeDisabledMessage(name: string, fn?: () => string): string | null {
  if (typeof fn !== 'function') return null
  try {
    const raw = fn()
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim()
    }
  } catch (err) {
    log.warn(`Tool '${name}' prefixHooks.disabledMessage failed:`, err)
  }
  return null
}

function safeFormatInstructionDelta(
  entry: {
    readonly key: string
    readonly formatDeltaNotice?: (delta: PromptInstructionDelta) => string | null | undefined
  },
  delta: PromptInstructionDelta,
): string | null {
  if (typeof entry.formatDeltaNotice !== 'function') return null
  try {
    const custom = entry.formatDeltaNotice(delta)
    if (typeof custom === 'string' && custom.trim().length > 0) {
      return custom.trim()
    }
  } catch (err) {
    log.warn(`Prompt instruction '${entry.key}' formatDeltaNotice failed:`, err)
  }
  return null
}

/**
 * Single core authority gating the `(systemPrompt, tools[])` prefix sent to LLM
 * providers across runtime plugin mutations (`enable` / `disable` / `reload` /
 * hot config updates).
 *
 * Within an active Prefix Epoch, the frozen `(systemPrompt, tools[])` never
 * changes (0% prompt-cache invalidation). Live runtime deltas are projected
 * into structured, UUID-scoped `capability_delta` tail messages with epoch-wide
 * delivery deduplication and bilingual self-consistent templates. The real
 * prefix refreshes ONLY at explicitly allowed cache-break boundaries via
 * `allowRefresh(reason)`.
 */
export class PromptPrefixGate {
  private readonly promptBuilder: SystemPromptBuilder
  private readonly tools: ToolRegistry
  private readonly scopeTag: string

  private epochId: string | null = null
  private frozenSystemPrompt: string | null = null
  private frozenTools: ToolDefinition[] | null = null
  private frozenToolsHash: string | null = null
  private frozenPromptHash: string | null = null
  private frozenModelHasVision: boolean | null = null

  private lastEpochToolsHash: string | null = null
  private lastEpochPromptHash: string | null = null
  private pendingRefreshReason: PrefixRefreshReason | null = null

  private readonly frozenToolsByName = new Map<string, FrozenToolRecord>()
  private readonly frozenInstructionsByKey = new Map<string, FrozenInstructionRecord>()
  private readonly announcedTools = new Map<string, AnnouncedToolState>()
  private readonly announcedInstructions = new Map<string, AnnouncedInstructionState>()
  private readonly deliveredToolSchemas = new Map<string, string>()
  private readonly deliveredInstructionTexts = new Map<string, string>()

  constructor(options: PromptPrefixGateOptions) {
    this.promptBuilder = options.promptBuilder
    this.tools = options.tools
    this.scopeTag = options.scopeLabel ? `[${options.scopeLabel}] ` : ''
  }

  get currentEpochId(): string | null {
    return this.epochId
  }

  get currentToolsHash(): string | null {
    return this.frozenToolsHash
  }

  get currentPromptHash(): string | null {
    return this.frozenPromptHash
  }

  /**
   * Returns the currently frozen system prompt without triggering a live
   * rebuild when an epoch is locked. Falls back to `promptBuilder.build()` only
   * before the first epoch has been locked.
   */
  currentFrozenSystemPrompt(): string {
    if (this.frozenSystemPrompt !== null) {
      return this.frozenSystemPrompt
    }
    return this.promptBuilder.build()
  }

  /**
   * Authorizes a prefix rebuild on the next `prepareTurnPrefix()` call (e.g.,
   * after memory compression, memory clear, recovery reset, explicit manual
   * `switch_model`, or manual admin refresh).
   */
  allowRefresh(reason: Exclude<PrefixRefreshReason, 'init'>): void {
    this.promptBuilder.refresh()
    if (this.frozenToolsHash !== null) {
      this.lastEpochToolsHash = this.frozenToolsHash
    }
    if (this.frozenPromptHash !== null) {
      this.lastEpochPromptHash = this.frozenPromptHash
    }
    this.pendingRefreshReason = reason
    this.epochId = null
    this.frozenSystemPrompt = null
    this.frozenTools = null
    this.frozenToolsHash = null
    this.frozenPromptHash = null
    this.frozenModelHasVision = null
    this.frozenToolsByName.clear()
    this.frozenInstructionsByKey.clear()
    this.announcedTools.clear()
    this.announcedInstructions.clear()
    this.deliveredToolSchemas.clear()
    this.deliveredInstructionTexts.clear()
  }

  /**
   * Prepares the `(systemPrompt, toolDefs, epochId)` for the upcoming LLM turn.
   *
   * - On cold start or after `allowRefresh(reason)`: locks a fresh UUID epoch
   *   from live state, seeds dedup tables, logs prefix hashes, and returns
   *   `deltaMessage: null`.
   * - Within a locked epoch: returns the byte-identical frozen prefix and
   *   computes steady-state deltas since the last announced state.
   */
  prepareTurnPrefix(options: { modelHasVision?: boolean } = {}): PreparedTurnPrefix {
    const locale = this.promptBuilder.promptLocale
    const requestedVision = options.modelHasVision ?? true

    return withLocale(locale, () => {
      if (
        this.epochId === null ||
        this.frozenSystemPrompt === null ||
        this.frozenTools === null ||
        this.frozenToolsHash === null ||
        this.frozenPromptHash === null ||
        this.frozenModelHasVision === null
      ) {
        return this.lockNewEpoch(requestedVision)
      }

      // Guard against accidental in-place mutation of frozen snapshots.
      const verifiedToolsHash = hashToolDefinitions(this.frozenTools)
      const verifiedPromptHash = hashSystemPrompt(this.frozenSystemPrompt)
      if (
        verifiedToolsHash !== this.frozenToolsHash ||
        verifiedPromptHash !== this.frozenPromptHash
      ) {
        log.warn(
          `${this.scopeTag}Prompt prefix drift detected within epoch ${this.epochId} ` +
            `(expected toolsHash=${this.frozenToolsHash} promptHash=${this.frozenPromptHash}, ` +
            `got toolsHash=${verifiedToolsHash} promptHash=${verifiedPromptHash})`,
        )
      }

      const deltaMessage = this.computeAndCommitDelta(this.frozenModelHasVision)
      return {
        systemPrompt: this.frozenSystemPrompt,
        toolDefs: this.frozenTools.map((def) => cloneJson(def)),
        epochId: this.epochId,
        toolsHash: this.frozenToolsHash,
        promptHash: this.frozenPromptHash,
        deltaMessage,
        refreshed: false,
      }
    })
  }

  /**
   * Checks whether `name` is a tool that was known in the current prefix epoch
   * (either in the frozen prefix or enabled earlier in this epoch) and has since
   * been disabled/unregistered. Returns a localized refusal message when so, or
   * `null` if the tool is currently active or was never known in this epoch.
   */
  resolveFrozenDisabledTool(name: string): string | null {
    if (this.tools.has(name)) return null
    const announced = this.announcedTools.get(name)
    const frozen = this.frozenToolsByName.get(name)
    if (!announced && !frozen) return null
    return withLocale(this.promptBuilder.promptLocale, () => {
      const custom = safeDisabledMessage(
        name,
        announced?.disabledMessage ?? frozen?.disabledMessage,
      )
      return custom ?? tr('prefix.tool_disabled_error', { name })
    })
  }

  /**
   * Produces a frozen prefix snapshot for a bubble.
   *
   * - `inheritParentEpoch: true` (newly spawned `full`-mode bubble) inherits
   *   parent's byte-identical frozen `systemPrompt`, frozen `toolDefs`, and
   *   `prefixEpochId` so turn 1 hits parent's KV cache verbatim.
   * - `inheritParentEpoch: false` (resumed, `participant`, `fresh`,
   *   subconscious, or post-compression/post-switch) mints a fresh isolated
   *   UUID epoch from current live state.
   */
  createBubbleSnapshot(options: BubblePrefixSnapshotOptions): BubblePrefixSnapshot {
    const locale = this.promptBuilder.promptLocale
    const modelHasVision = options.modelHasVision ?? true

    return withLocale(locale, () => {
      if (
        options.inheritParentEpoch &&
        this.epochId !== null &&
        this.frozenSystemPrompt !== null &&
        this.frozenTools !== null &&
        this.frozenToolsHash !== null &&
        this.frozenPromptHash !== null &&
        this.frozenModelHasVision === modelHasVision
      ) {
        const toolDefs = options.hideIntercepted
          ? this.frozenTools
              .filter((def) => !options.scopedTools.isIntercepted(def.name))
              .map((def) => cloneJson(def))
          : this.frozenTools.map((def) => cloneJson(def))
        const disabledMessages = new Map<string, () => string>()
        for (const [name, rec] of this.frozenToolsByName.entries()) {
          if (rec.disabledMessage) disabledMessages.set(name, rec.disabledMessage)
        }
        const frozenToolNames = new Set(toolDefs.map((def) => def.name))
        for (const [name, state] of this.announcedTools.entries()) {
          if (!options.hideIntercepted || !options.scopedTools.isIntercepted(name)) {
            frozenToolNames.add(name)
          }
          if (state.disabledMessage) disabledMessages.set(name, state.disabledMessage)
        }
        return {
          systemPrompt: this.frozenSystemPrompt,
          toolDefs,
          prefixEpochId: this.epochId,
          toolsHash: options.hideIntercepted ? hashToolDefinitions(toolDefs) : this.frozenToolsHash,
          promptHash: this.frozenPromptHash,
          frozenToolNames,
          disabledMessages,
        }
      }

      const systemPrompt = this.promptBuilder.build()
      const liveTools = options.scopedTools.listTools({ modelHasVision })
      const visibleTools = options.hideIntercepted
        ? liveTools.filter((tool) => !options.scopedTools.isIntercepted(tool.definition.name))
        : liveTools
      const toolDefs = visibleTools.map((tool) =>
        cloneJson(localizeToolDefinition(tool.definition)),
      )
      const disabledMessages = new Map<string, () => string>()
      for (const tool of visibleTools) {
        if (tool.prefixHooks?.disabledMessage) {
          disabledMessages.set(tool.definition.name, tool.prefixHooks.disabledMessage)
        }
      }
      return {
        systemPrompt,
        toolDefs,
        prefixEpochId: randomUUID(),
        toolsHash: hashToolDefinitions(toolDefs),
        promptHash: hashSystemPrompt(systemPrompt),
        frozenToolNames: new Set(toolDefs.map((def) => def.name)),
        disabledMessages,
      }
    })
  }

  private lockNewEpoch(modelHasVision: boolean): PreparedTurnPrefix {
    const reason: PrefixRefreshReason = this.pendingRefreshReason ?? 'init'
    this.pendingRefreshReason = null

    const epochId = randomUUID()
    const systemPrompt = this.promptBuilder.build()
    const liveTools = this.snapshotLiveTools(modelHasVision)
    const liveInstructions = this.snapshotLiveInstructions()

    const frozenDefs = liveTools.map((rec) => cloneJson(rec.definition))
    const toolsHash = hashToolDefinitions(frozenDefs)
    const promptHash = hashSystemPrompt(systemPrompt)

    this.epochId = epochId
    this.frozenSystemPrompt = systemPrompt
    this.frozenTools = frozenDefs
    this.frozenToolsHash = toolsHash
    this.frozenPromptHash = promptHash
    this.frozenModelHasVision = modelHasVision

    this.frozenToolsByName.clear()
    this.announcedTools.clear()
    this.deliveredToolSchemas.clear()
    for (const rec of liveTools) {
      this.frozenToolsByName.set(rec.name, {
        name: rec.name,
        definition: cloneJson(rec.definition),
        wireSpec: cloneJson(rec.wireSpec),
        definitionHash: rec.definitionHash,
        ...(rec.disabledMessage ? { disabledMessage: rec.disabledMessage } : {}),
      })
      this.announcedTools.set(rec.name, {
        available: true,
        definitionHash: rec.definitionHash,
        runtimeState: rec.runtimeState,
        hasStateHook: rec.hasStateHook,
        ...(rec.disabledMessage ? { disabledMessage: rec.disabledMessage } : {}),
      })
      this.deliveredToolSchemas.set(rec.name, rec.definitionHash)
    }

    this.frozenInstructionsByKey.clear()
    this.announcedInstructions.clear()
    this.deliveredInstructionTexts.clear()
    for (const entry of liveInstructions) {
      const textHash = shortHash(entry.text)
      this.frozenInstructionsByKey.set(entry.key, {
        key: entry.key,
        pluginId: entry.pluginId,
        id: entry.id,
        label: entry.label,
        text: entry.text,
        textHash,
      })
      this.announcedInstructions.set(entry.key, {
        active: true,
        pluginId: entry.pluginId,
        id: entry.id,
        label: entry.label,
        text: entry.text,
        textHash,
        ...(entry.formatDeltaNotice ? { formatDeltaNotice: entry.formatDeltaNotice } : {}),
      })
      this.deliveredInstructionTexts.set(entry.key, textHash)
    }

    if (reason === 'init') {
      log.info(
        `${this.scopeTag}Prompt prefix locked (reason=init, epoch=${epochId}, ` +
          `tools=${frozenDefs.length}, toolsHash=${toolsHash}, promptHash=${promptHash})`,
      )
    } else if (toolsHash !== this.lastEpochToolsHash || promptHash !== this.lastEpochPromptHash) {
      log.info(
        `${this.scopeTag}Prompt prefix refreshed (reason=${reason}, epoch=${epochId}, ` +
          `tools=${frozenDefs.length}, toolsHash=${toolsHash}, promptHash=${promptHash})`,
      )
    } else {
      log.debug(
        `${this.scopeTag}Prompt prefix epoch rotated with unchanged hashes ` +
          `(reason=${reason}, epoch=${epochId}, tools=${frozenDefs.length}, ` +
          `toolsHash=${toolsHash}, promptHash=${promptHash})`,
      )
    }

    return {
      systemPrompt,
      toolDefs: frozenDefs.map((def) => cloneJson(def)),
      epochId,
      toolsHash,
      promptHash,
      deltaMessage: null,
      refreshed: true,
    }
  }

  private snapshotLiveTools(modelHasVision: boolean): LiveToolRecord[] {
    const tools = this.tools.listTools({ modelHasVision })
    return tools.map((tool) => {
      const definition = localizeToolDefinition(tool.definition)
      const wireSpec = toWireToolSpec(definition)
      const definitionHash = hashToolSpec(wireSpec)
      const hasStateHook = typeof tool.prefixHooks?.describeRuntimeState === 'function'
      const runtimeState = safeDescribeRuntimeState(tool)
      return {
        tool,
        name: definition.name,
        definition,
        wireSpec,
        definitionHash,
        hasStateHook,
        runtimeState,
        ...(tool.prefixHooks?.disabledMessage
          ? { disabledMessage: tool.prefixHooks.disabledMessage }
          : {}),
      }
    })
  }

  private snapshotLiveInstructions(): ResolvedPromptInstructionEntry[] {
    const entries = this.promptBuilder.resolvePromptInstructionEntries()
    if (entries.length > 0 && this.promptBuilder.isChannelProgressEnabled) {
      return [
        ...entries,
        {
          pluginId: 'core',
          key: 'core:channel_progress',
          id: 'core:channel_progress',
          label: tr('prefix.channel_progress_label'),
          text: tr('prompt.channel.progress'),
        },
      ]
    }
    return entries
  }

  private computeAndCommitDelta(modelHasVision: boolean): WireMessage | null {
    const liveToolsList = this.snapshotLiveTools(modelHasVision)
    const liveToolsByName = new Map(liveToolsList.map((rec) => [rec.name, rec]))

    const deltaAddedTools: CapabilityDeltaTool[] = []
    const deltaUpdatedTools: CapabilityDeltaTool[] = []
    const deltaRemovedTools: string[] = []
    const deltaReEnabledTools: string[] = []

    const firstAddedTools: CapabilityDeltaTool[] = []
    const reEnabledFrozenNames: string[] = []
    const reEnabledEarlierNames: string[] = []
    const removedFrozenNames: string[] = []
    const removedUnlistedNames: string[] = []
    const stateUpdatedNotices: Array<{ name: string; state: string }> = []
    const schemaUpdatedNotices: Array<{ name: string; spec: CapabilityDeltaTool }> = []

    // 1. Inspect currently live tools (newly added, re-enabled, state/schema updated)
    for (const live of liveToolsList) {
      const prev = this.announcedTools.get(live.name)
      const frozen = this.frozenToolsByName.get(live.name)

      if (!prev || !prev.available) {
        // Transition: off -> on
        if (frozen) {
          // Originally in frozen prefix; re-enabled after intra-epoch disable.
          const prevDeliveredHash = this.deliveredToolSchemas.get(live.name)
          if (live.hasStateHook) {
            deltaReEnabledTools.push(live.name)
            reEnabledFrozenNames.push(live.name)
            if (live.runtimeState !== null && live.runtimeState !== (prev?.runtimeState ?? null)) {
              stateUpdatedNotices.push({ name: live.name, state: live.runtimeState })
            }
          } else if (prevDeliveredHash !== undefined && prevDeliveredHash !== live.definitionHash) {
            // Disabled, modified schema, then re-enabled.
            this.deliveredToolSchemas.set(live.name, live.definitionHash)
            deltaUpdatedTools.push(live.wireSpec)
            reEnabledFrozenNames.push(live.name)
            schemaUpdatedNotices.push({ name: live.name, spec: live.wireSpec })
          } else {
            deltaReEnabledTools.push(live.name)
            reEnabledFrozenNames.push(live.name)
          }
        } else {
          // Tool was NOT in frozen prefix.
          const prevDeliveredHash = this.deliveredToolSchemas.get(live.name)
          if (prevDeliveredHash === undefined) {
            // First time enabled in this epoch.
            this.deliveredToolSchemas.set(live.name, live.definitionHash)
            deltaAddedTools.push(live.wireSpec)
            firstAddedTools.push(live.wireSpec)
          } else if (prevDeliveredHash === live.definitionHash) {
            // Re-enabled with identical schema already delivered earlier in this epoch.
            deltaReEnabledTools.push(live.name)
            reEnabledEarlierNames.push(live.name)
            if (
              live.hasStateHook &&
              live.runtimeState !== null &&
              live.runtimeState !== (prev?.runtimeState ?? null)
            ) {
              stateUpdatedNotices.push({ name: live.name, state: live.runtimeState })
            }
          } else {
            // Previously delivered, disabled, schema modified, then re-enabled.
            // Use the plain re-enabled line (without "same definitions as earlier")
            // alongside the updated schema notice so the two lines never contradict.
            this.deliveredToolSchemas.set(live.name, live.definitionHash)
            deltaUpdatedTools.push(live.wireSpec)
            reEnabledFrozenNames.push(live.name)
            schemaUpdatedNotices.push({ name: live.name, spec: live.wireSpec })
          }
        }
        this.announcedTools.set(live.name, {
          available: true,
          definitionHash: live.definitionHash,
          runtimeState: live.runtimeState,
          hasStateHook: live.hasStateHook,
          ...(live.disabledMessage ? { disabledMessage: live.disabledMessage } : {}),
        })
        continue
      }

      // Transition: on -> on (check runtime state hook or hookless schema drift)
      if (live.hasStateHook) {
        if (live.runtimeState !== prev.runtimeState && live.runtimeState !== null) {
          stateUpdatedNotices.push({ name: live.name, state: live.runtimeState })
        }
      } else if (live.definitionHash !== prev.definitionHash) {
        this.deliveredToolSchemas.set(live.name, live.definitionHash)
        deltaUpdatedTools.push(live.wireSpec)
        schemaUpdatedNotices.push({ name: live.name, spec: live.wireSpec })
      }
      this.announcedTools.set(live.name, {
        available: true,
        definitionHash: live.definitionHash,
        runtimeState: live.runtimeState,
        hasStateHook: live.hasStateHook,
        ...(live.disabledMessage ? { disabledMessage: live.disabledMessage } : {}),
      })
    }

    // 2. Inspect previously active tools that are now absent (on -> off)
    for (const [name, prev] of this.announcedTools.entries()) {
      if (!prev.available || liveToolsByName.has(name)) continue
      deltaRemovedTools.push(name)
      if (this.frozenToolsByName.has(name)) {
        removedFrozenNames.push(name)
      } else {
        removedUnlistedNames.push(name)
      }
      this.announcedTools.set(name, {
        ...prev,
        available: false,
      })
    }

    // 3. Inspect prompt instructions (always emitted as text in all wire modes)
    const liveInstructions = this.snapshotLiveInstructions()
    const liveInstructionsByKey = new Map(liveInstructions.map((entry) => [entry.key, entry]))
    const instructionLines: string[] = []

    for (const live of liveInstructions) {
      const textHash = shortHash(live.text)
      const prev = this.announcedInstructions.get(live.key)
      const frozen = this.frozenInstructionsByKey.get(live.key)

      if (!prev || !prev.active) {
        const prevDeliveredHash = this.deliveredInstructionTexts.get(live.key)
        if (prevDeliveredHash === textHash) {
          const delta: PromptInstructionDelta = {
            kind: 're_enabled',
            pluginId: live.pluginId,
            key: live.key,
            id: live.id,
            label: live.label,
            nextText: live.text,
            frozenText: frozen?.text ?? null,
            alreadyDelivered: true,
          }
          const custom = safeFormatInstructionDelta(live, delta)
          if (custom) {
            instructionLines.push(custom)
          } else if (frozen && frozen.textHash === textHash) {
            instructionLines.push(
              tr('prefix.instruction_re_enabled_frozen', { label: live.label, key: live.key }),
            )
          } else {
            instructionLines.push(
              tr('prefix.instruction_re_enabled_earlier', { label: live.label, key: live.key }),
            )
          }
        } else {
          const alreadyDelivered = prevDeliveredHash !== undefined
          this.deliveredInstructionTexts.set(live.key, textHash)
          const delta: PromptInstructionDelta = {
            kind: prev ? 'updated' : 'added',
            pluginId: live.pluginId,
            key: live.key,
            id: live.id,
            label: live.label,
            nextText: live.text,
            frozenText: frozen?.text ?? null,
            alreadyDelivered,
          }
          const custom = safeFormatInstructionDelta(live, delta)
          instructionLines.push(
            custom ??
              tr('prefix.instruction_active', {
                label: live.label,
                key: live.key,
                body: live.text,
              }),
          )
        }
        this.announcedInstructions.set(live.key, {
          active: true,
          pluginId: live.pluginId,
          id: live.id,
          label: live.label,
          text: live.text,
          textHash,
          ...(live.formatDeltaNotice ? { formatDeltaNotice: live.formatDeltaNotice } : {}),
        })
        continue
      }

      if (textHash !== prev.textHash) {
        this.deliveredInstructionTexts.set(live.key, textHash)
        const delta: PromptInstructionDelta = {
          kind: 'updated',
          pluginId: live.pluginId,
          key: live.key,
          id: live.id,
          label: live.label,
          nextText: live.text,
          frozenText: frozen?.text ?? null,
          alreadyDelivered: true,
        }
        const custom = safeFormatInstructionDelta(live, delta)
        instructionLines.push(
          custom ??
            tr('prefix.instruction_active', {
              label: live.label,
              key: live.key,
              body: live.text,
            }),
        )
      }
      this.announcedInstructions.set(live.key, {
        active: true,
        pluginId: live.pluginId,
        id: live.id,
        label: live.label,
        text: live.text,
        textHash,
        ...(live.formatDeltaNotice ? { formatDeltaNotice: live.formatDeltaNotice } : {}),
      })
    }

    for (const [key, prev] of this.announcedInstructions.entries()) {
      if (!prev.active || liveInstructionsByKey.has(key)) continue
      const frozen = this.frozenInstructionsByKey.get(key)
      const delta: PromptInstructionDelta = {
        kind: 'removed',
        pluginId: prev.pluginId,
        key,
        id: prev.id,
        label: prev.label,
        nextText: '',
        frozenText: frozen?.text ?? null,
        alreadyDelivered: this.deliveredInstructionTexts.has(key),
      }
      const custom = safeFormatInstructionDelta(
        { key, formatDeltaNotice: prev.formatDeltaNotice },
        delta,
      )
      instructionLines.push(custom ?? tr('prefix.instruction_disabled', { label: prev.label, key }))
      this.announcedInstructions.set(key, {
        ...prev,
        active: false,
      })
    }

    // 4. Assemble full text fallback + native & additive supplement texts
    const textLines: string[] = []
    const nativeSupplementLines: string[] = []
    const additiveSupplementLines: string[] = []

    if (firstAddedTools.length > 0) {
      const names = firstAddedTools.map((t) => t.name).join(', ')
      const schemas = firstAddedTools.map(formatCompactToolSchema).join('\n')
      textLines.push(tr('prefix.tool_added_text', { names, schemas }))
    }
    if (removedFrozenNames.length > 0) {
      const names = removedFrozenNames.join(', ')
      const line = tr('prefix.tool_removed_frozen', { names })
      textLines.push(line)
      additiveSupplementLines.push(line)
    }
    if (removedUnlistedNames.length > 0) {
      const names = removedUnlistedNames.join(', ')
      const line = tr('prefix.tool_removed_unlisted', { names })
      textLines.push(line)
      additiveSupplementLines.push(line)
    }
    if (reEnabledFrozenNames.length > 0) {
      const names = reEnabledFrozenNames.join(', ')
      const line = tr('prefix.tool_re_enabled_frozen', { names })
      textLines.push(line)
      additiveSupplementLines.push(line)
    }
    if (reEnabledEarlierNames.length > 0) {
      const names = reEnabledEarlierNames.join(', ')
      const line = tr('prefix.tool_re_enabled_earlier', { names })
      textLines.push(line)
      additiveSupplementLines.push(line)
    }
    for (const item of stateUpdatedNotices) {
      const line = tr('prefix.tool_state_updated', { name: item.name, state: item.state })
      textLines.push(line)
      nativeSupplementLines.push(line)
      additiveSupplementLines.push(line)
    }
    for (const item of schemaUpdatedNotices) {
      const schema = formatCompactToolSchema(item.spec)
      const line = tr('prefix.tool_schema_updated', { name: item.name, schema })
      textLines.push(line)
      additiveSupplementLines.push(line)
    }
    for (const line of instructionLines) {
      textLines.push(line)
      nativeSupplementLines.push(line)
      additiveSupplementLines.push(line)
    }

    const hasStructuredToolDelta =
      deltaAddedTools.length > 0 ||
      deltaUpdatedTools.length > 0 ||
      deltaRemovedTools.length > 0 ||
      deltaReEnabledTools.length > 0

    if (!hasStructuredToolDelta && textLines.length === 0) {
      return null
    }

    const header = tr('prefix.header')
    const content = [header, ...textLines].join('\n')
    const nativeSupplement =
      nativeSupplementLines.length > 0 ? [header, ...nativeSupplementLines].join('\n') : ''
    const additiveSupplement =
      additiveSupplementLines.length > 0 ? [header, ...additiveSupplementLines].join('\n') : ''

    const capabilityDelta: CapabilityDelta = {
      ...(deltaAddedTools.length > 0 ? { added_tools: deltaAddedTools } : {}),
      ...(deltaUpdatedTools.length > 0 ? { updated_tools: deltaUpdatedTools } : {}),
      ...(deltaRemovedTools.length > 0 ? { removed_tools: deltaRemovedTools } : {}),
      ...(deltaReEnabledTools.length > 0 ? { re_enabled_tools: deltaReEnabledTools } : {}),
      native_supplement_text: nativeSupplement,
      additive_supplement_text: additiveSupplement,
    }

    return {
      role: 'user',
      content,
      source: 'capability_change',
      timestamp: new Date().toISOString(),
      prefix_epoch_id: this.epochId!,
      capability_delta: capabilityDelta,
    }
  }
}
