import { createHash, randomUUID } from 'node:crypto'
import {
  PrefixEpochSnapshotSchema,
  type CapabilityContextDelta,
  type CapabilityDelta,
  type CapabilityDeltaTool,
  type PrefixEpochSnapshot,
  type SupportedLocale,
  type WireMessage,
} from '@coworker/contracts'
import { currentLocale, tr, withLocale } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import type { Tool, ToolDefinition, ToolRegistry } from '../tools/registry.js'
import { localizeToolDefinition } from '../tools/schema.js'
import type { ResolvedPromptInstructionEntry, SystemPromptBuilder } from './systemPrompt.js'

const log = getLogger('core.prefixSession')

export type PrefixRefreshReason =
  'init' | 'compression' | 'clear' | 'recovery' | 'model_switch' | 'manual'

export type ToolDeltaWireMode = 'changes' | 'additions' | 'text_fallback'

export interface PreparedTurnPrefix {
  readonly systemPrompt: string
  readonly toolDefs: ToolDefinition[]
  readonly epochId: string
  readonly locale: SupportedLocale
  readonly toolsHash: string
  readonly promptHash: string
  /** Structured capability delta message to append to short-term memory, or `null`. */
  readonly deltaMessage: WireMessage | null
  /** Whether a fresh prefix epoch was initialized or rotated on this turn. */
  readonly refreshed: boolean
}

export interface PrefixSessionOptions {
  readonly promptBuilder?: SystemPromptBuilder | null
  /** Static system prompt fallback when no `promptBuilder` is supplied. */
  readonly fallbackSystemPrompt?: string
  /** Explicit locale override when no `promptBuilder` is supplied. */
  readonly locale?: SupportedLocale
  readonly tools: ToolRegistry
  /** Optional scope identifier for structured logs (e.g. `'main'`, `'sprite:spr_1'`, `'bubble:bbl_1'`). */
  readonly scopeLabel?: string
  /**
   * Whether mid-epoch diffs emit `capability_delta` messages.
   * Defaults to `true` (main line & sprites); bubbles pass `false`.
   */
  readonly emitDeltas?: boolean
  /** Pure-JSON epoch snapshot restored from persistence or inherited synchronously from a parent session. */
  readonly initialEpoch?: PrefixEpochSnapshot | null
  /** Optional callback fired whenever the active epoch is created, rotated, or updated by a delta. */
  readonly onEpochChange?: (epoch: PrefixEpochSnapshot) => void
}

export interface ForkBubbleSessionOptions {
  readonly tools: ToolRegistry
  readonly scopeLabel?: string
  readonly modelHasVision?: boolean
  readonly hideIntercepted?: boolean
  /**
   * When `true` (newly spawned `full`-mode bubble on the same model), clones
   * this session's current pure-JSON `PrefixEpoch` verbatim so turn 1 hits the
   * parent's KV cache. When `false`, creates an isolated session that mints a
   * fresh UUID epoch from live state on turn 1.
   */
  readonly inheritParentEpoch: boolean
}

interface LiveToolRecord {
  readonly name: string
  readonly definition: ToolDefinition
  readonly wireSpec: CapabilityDeltaTool
  readonly definitionHash: string
  readonly runtimeState:
    { readonly status: 'ok'; readonly value: string | null } | { readonly status: 'error' }
}

const CONTEXT_KEY_INSTRUCTION_PREFIX = 'instruction:'
const CONTEXT_KEY_TOOL_STATE_PREFIX = 'tool_state:'

function instructionContextKey(key: string): string {
  return `${CONTEXT_KEY_INSTRUCTION_PREFIX}${key}`
}

function toolStateContextKey(toolName: string): string {
  return `${CONTEXT_KEY_TOOL_STATE_PREFIX}${toolName}`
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

export function hashToolDefinitions(
  defs: readonly Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[],
): string {
  return shortHash(canonicalJson(defs.map((d) => toWireToolSpec(d))))
}

export function hashSystemPrompt(prompt: string): string {
  return shortHash(prompt)
}

function readToolRuntimeState(
  tool: Tool,
): { readonly status: 'ok'; readonly value: string | null } | { readonly status: 'error' } {
  if (typeof tool.runtimeState !== 'function') {
    return { status: 'ok', value: null }
  }
  try {
    const raw = tool.runtimeState()
    if (typeof raw !== 'string') return { status: 'ok', value: null }
    const trimmed = raw.trim()
    return { status: 'ok', value: trimmed.length > 0 ? trimmed : null }
  } catch (err) {
    log.warn(`Tool '${tool.definition.name}' runtimeState() failed:`, err)
    return { status: 'error' }
  }
}

function snapshotLiveTools(tools: ToolRegistry, modelHasVision: boolean): LiveToolRecord[] {
  return tools.listTools({ modelHasVision }).map((tool) => {
    const localized = localizeToolDefinition(tool.definition)
    const wireSpec = toWireToolSpec(localized)
    return {
      name: wireSpec.name,
      definition: localized,
      wireSpec,
      definitionHash: hashToolSpec(wireSpec),
      runtimeState: readToolRuntimeState(tool),
    }
  })
}

/**
 * Renders the `[TOOL_STATE]` tail section appended to the frozen system prompt
 * immediately before `tools[]` when at least one tool reports runtime state.
 */
export function renderToolStateSection(
  entries: ReadonlyArray<{ readonly name: string; readonly state: string }>,
): string {
  if (entries.length === 0) return ''
  const lines = [
    '[TOOL_STATE]',
    tr('prefix.tool_state_intro'),
    ...entries.map((entry) => `- ${entry.name}: ${entry.state}`),
  ]
  return lines.join('\n')
}

function appendToolStateSection(basePrompt: string, toolStateBlock: string): string {
  if (!toolStateBlock) return basePrompt
  const trimmed = basePrompt.trimEnd()
  if (!trimmed) return `${toolStateBlock}\n`
  return `${trimmed}\n\n${toolStateBlock}\n`
}

/**
 * Projects a pure semantic `CapabilityDelta` into localized text for a target
 * wire mode (`changes` / `additions` / `text_fallback`). Returns `''` when no
 * text lines are needed for the chosen mode.
 */
export function formatCapabilityDelta(
  delta: CapabilityDelta,
  mode: ToolDeltaWireMode,
  locale: SupportedLocale,
  frozenToolNames?: ReadonlySet<string>,
): string {
  return withLocale(locale, () => {
    const lines: string[] = []
    const frozen = frozenToolNames ?? new Set<string>()
    const updatedNames = new Set((delta.updated_tools ?? []).map((spec) => spec.name))

    if (mode === 'text_fallback' && delta.added_tools && delta.added_tools.length > 0) {
      lines.push(
        tr('prefix.tool_added_text', {
          names: delta.added_tools.map((spec) => spec.name).join(', '),
          schemas: delta.added_tools.map((spec) => formatCompactToolSchema(spec)).join('\n'),
        }),
      )
    }

    if (mode !== 'changes') {
      const reEnabled = delta.re_enabled_tools ?? []
      if (reEnabled.length > 0) {
        const plainNames = reEnabled.filter((name) => frozen.has(name) || updatedNames.has(name))
        const earlierNames = reEnabled.filter(
          (name) => !frozen.has(name) && !updatedNames.has(name),
        )
        if (plainNames.length > 0) {
          lines.push(tr('prefix.tool_re_enabled_frozen', { names: plainNames.join(', ') }))
        }
        if (earlierNames.length > 0) {
          lines.push(tr('prefix.tool_re_enabled_earlier', { names: earlierNames.join(', ') }))
        }
      }

      const removed = delta.removed_tools ?? []
      if (removed.length > 0) {
        const frozenRemoved = removed.filter((name) => frozen.has(name))
        const unlistedRemoved = removed.filter((name) => !frozen.has(name))
        if (frozenRemoved.length > 0) {
          lines.push(tr('prefix.tool_removed_frozen', { names: frozenRemoved.join(', ') }))
        }
        if (unlistedRemoved.length > 0) {
          lines.push(tr('prefix.tool_removed_unlisted', { names: unlistedRemoved.join(', ') }))
        }
      }

      for (const spec of delta.updated_tools ?? []) {
        lines.push(
          tr('prefix.tool_schema_updated', {
            name: spec.name,
            schema: formatCompactToolSchema(spec),
          }),
        )
      }
    }

    for (const item of delta.context_changes ?? []) {
      if (item.kind === 'tool_state') {
        if ((item.action === 'added' || item.action === 'updated') && item.text) {
          lines.push(tr('prefix.tool_state_updated', { name: item.label, state: item.text }))
        } else if (item.action === 'removed') {
          lines.push(tr('prefix.tool_state_cleared', { name: item.label }))
        }
        continue
      }
      if ((item.action === 'added' || item.action === 'updated') && item.text) {
        lines.push(
          tr('prefix.instruction_active', {
            label: item.label,
            key: item.key,
            body: item.text,
          }),
        )
      } else if (item.action === 'removed') {
        lines.push(tr('prefix.instruction_disabled', { label: item.label, key: item.key }))
      } else if (item.action === 're_enabled') {
        lines.push(
          tr(
            item.in_frozen_prefix
              ? 'prefix.instruction_re_enabled_frozen'
              : 'prefix.instruction_re_enabled_earlier',
            { label: item.label, key: item.key },
          ),
        )
      }
    }

    if (lines.length === 0) return ''
    return `${tr('prefix.header')}\n${lines.join('\n')}`
  })
}

/**
 * Pure function that locks a brand-new JSON-serializable `PrefixEpochSnapshot`
 * from live prompt, instruction, and tool state.
 */
export function lockPrefixEpoch(options: {
  readonly locale: SupportedLocale
  readonly modelHasVision: boolean
  readonly basePrompt: string
  readonly liveInstructions: readonly ResolvedPromptInstructionEntry[]
  readonly tools: ToolRegistry
  readonly epochId?: string
  readonly staticPromptHash?: string
  /** Whether to append `[TOOL_STATE]` for tools declaring `runtimeState()`. Defaults to `true`. */
  readonly includeToolState?: boolean
}): PrefixEpochSnapshot {
  return withLocale(options.locale, () => {
    const includeToolState = options.includeToolState ?? true
    const liveTools = snapshotLiveTools(options.tools, options.modelHasVision)
    const toolStateEntries: Array<{ name: string; state: string }> = []
    const frozenTools: PrefixEpochSnapshot['frozen_tools'] = []
    const activeTools: PrefixEpochSnapshot['active_tools'] = {}
    const deliveredToolHashes: Record<string, string> = {}
    const frozenContextHashes: Record<string, string> = {}
    const activeContext: PrefixEpochSnapshot['active_context'] = {}
    const deliveredContextHashes: Record<string, string> = {}

    for (const rec of liveTools) {
      frozenTools.push(cloneJson(rec.definition))
      activeTools[rec.name] = {
        available: true,
        definition_hash: rec.definitionHash,
      }
      deliveredToolHashes[rec.name] = rec.definitionHash
      if (includeToolState && rec.runtimeState.status === 'ok' && rec.runtimeState.value !== null) {
        const ctxKey = toolStateContextKey(rec.name)
        const textHash = shortHash(rec.runtimeState.value)
        toolStateEntries.push({ name: rec.name, state: rec.runtimeState.value })
        frozenContextHashes[ctxKey] = textHash
        activeContext[ctxKey] = {
          active: true,
          kind: 'tool_state',
          label: rec.name,
          text_hash: textHash,
        }
        deliveredContextHashes[ctxKey] = textHash
      }
    }

    for (const entry of options.liveInstructions) {
      const ctxKey = instructionContextKey(entry.key)
      const textHash = shortHash(entry.text)
      frozenContextHashes[ctxKey] = textHash
      activeContext[ctxKey] = {
        active: true,
        kind: 'instruction',
        label: entry.label,
        text_hash: textHash,
      }
      deliveredContextHashes[ctxKey] = textHash
    }

    const systemPrompt = appendToolStateSection(
      options.basePrompt,
      renderToolStateSection(toolStateEntries),
    )

    return {
      id: options.epochId ?? randomUUID(),
      locale: options.locale,
      model_has_vision: options.modelHasVision,
      system_prompt: systemPrompt,
      prompt_hash: hashSystemPrompt(systemPrompt),
      tools_hash: hashToolDefinitions(frozenTools),
      ...(options.staticPromptHash ? { static_prompt_hash: options.staticPromptHash } : {}),
      frozen_tools: frozenTools,
      active_tools: activeTools,
      delivered_tool_hashes: deliveredToolHashes,
      frozen_context_hashes: frozenContextHashes,
      active_context: activeContext,
      delivered_context_hashes: deliveredContextHashes,
    }
  })
}

/**
 * Pure function that diffs live tools and live prompt instructions against an
 * active `PrefixEpochSnapshot`, returning the updated snapshot and any pure
 * semantic `CapabilityDelta` to emit (or `null` when nothing changed).
 */
export function diffPrefixEpoch(
  epoch: PrefixEpochSnapshot,
  tools: ToolRegistry,
  liveInstructions: readonly ResolvedPromptInstructionEntry[],
): { readonly nextEpoch: PrefixEpochSnapshot; readonly delta: CapabilityDelta | null } {
  return withLocale(epoch.locale, () => {
    const liveTools = snapshotLiveTools(tools, epoch.model_has_vision)
    const liveToolsByName = new Map(liveTools.map((rec) => [rec.name, rec]))

    const nextActiveTools: PrefixEpochSnapshot['active_tools'] = { ...epoch.active_tools }
    const nextDeliveredToolHashes: Record<string, string> = { ...epoch.delivered_tool_hashes }
    const nextActiveContext: PrefixEpochSnapshot['active_context'] = { ...epoch.active_context }
    const nextDeliveredContextHashes: Record<string, string> = {
      ...epoch.delivered_context_hashes,
    }

    const addedTools: CapabilityDeltaTool[] = []
    const updatedTools: CapabilityDeltaTool[] = []
    const removedTools: string[] = []
    const reEnabledTools: string[] = []
    const contextChanges: CapabilityContextDelta[] = []
    let stateMutated = false

    // 1. Live tools: added, re-enabled, or unexpected schema drift.
    for (const live of liveTools) {
      const prev = epoch.active_tools[live.name]
      const prevDeliveredHash = epoch.delivered_tool_hashes[live.name]
      if (!prev || !prev.available) {
        if (prevDeliveredHash === undefined) {
          addedTools.push(live.wireSpec)
          nextDeliveredToolHashes[live.name] = live.definitionHash
        } else if (prevDeliveredHash === live.definitionHash) {
          reEnabledTools.push(live.name)
        } else {
          updatedTools.push(live.wireSpec)
          reEnabledTools.push(live.name)
          nextDeliveredToolHashes[live.name] = live.definitionHash
        }
        nextActiveTools[live.name] = {
          available: true,
          definition_hash: live.definitionHash,
        }
        stateMutated = true
      } else if (live.definitionHash !== prev.definition_hash) {
        updatedTools.push(live.wireSpec)
        nextDeliveredToolHashes[live.name] = live.definitionHash
        nextActiveTools[live.name] = {
          available: true,
          definition_hash: live.definitionHash,
        }
        stateMutated = true
      }
    }

    // 2. Removed tools: previously active, now absent.
    for (const [name, prev] of Object.entries(epoch.active_tools)) {
      if (!prev.available || liveToolsByName.has(name)) continue
      removedTools.push(name)
      nextActiveTools[name] = { ...prev, available: false }
      stateMutated = true
    }

    // 3. Prompt instructions (unified context entries, kind='instruction').
    const liveInstructionKeys = new Set(liveInstructions.map((entry) => entry.key))
    for (const entry of liveInstructions) {
      const ctxKey = instructionContextKey(entry.key)
      const textHash = shortHash(entry.text)
      const prev = epoch.active_context[ctxKey]
      const frozenHash = epoch.frozen_context_hashes[ctxKey]
      const prevDeliveredHash = epoch.delivered_context_hashes[ctxKey]

      if (!prev || !prev.active) {
        if (prevDeliveredHash === textHash) {
          contextChanges.push({
            kind: 'instruction',
            action: 're_enabled',
            key: entry.key,
            label: entry.label,
            in_frozen_prefix: frozenHash === textHash,
          })
        } else {
          nextDeliveredContextHashes[ctxKey] = textHash
          contextChanges.push({
            kind: 'instruction',
            action: prev ? 'updated' : 'added',
            key: entry.key,
            label: entry.label,
            text: entry.text,
            in_frozen_prefix: frozenHash !== undefined,
          })
        }
        nextActiveContext[ctxKey] = {
          active: true,
          kind: 'instruction',
          label: entry.label,
          text_hash: textHash,
        }
        stateMutated = true
      } else if (textHash !== prev.text_hash) {
        nextDeliveredContextHashes[ctxKey] = textHash
        contextChanges.push({
          kind: 'instruction',
          action: 'updated',
          key: entry.key,
          label: entry.label,
          text: entry.text,
          in_frozen_prefix: frozenHash !== undefined,
        })
        nextActiveContext[ctxKey] = {
          active: true,
          kind: 'instruction',
          label: entry.label,
          text_hash: textHash,
        }
        stateMutated = true
      } else if (entry.label !== prev.label) {
        nextActiveContext[ctxKey] = { ...prev, label: entry.label }
        stateMutated = true
      }
    }

    for (const [ctxKey, prev] of Object.entries(epoch.active_context)) {
      if (prev.kind !== 'instruction' || !prev.active) continue
      const entryKey = ctxKey.slice(CONTEXT_KEY_INSTRUCTION_PREFIX.length)
      if (liveInstructionKeys.has(entryKey)) continue
      contextChanges.push({
        kind: 'instruction',
        action: 'removed',
        key: entryKey,
        label: prev.label,
        in_frozen_prefix: Object.prototype.hasOwnProperty.call(epoch.frozen_context_hashes, ctxKey),
      })
      nextActiveContext[ctxKey] = { ...prev, active: false }
      stateMutated = true
    }

    // 4. Tool runtime states (unified context entries, kind='tool_state').
    for (const live of liveTools) {
      const ctxKey = toolStateContextKey(live.name)
      const prev = epoch.active_context[ctxKey]
      if (live.runtimeState.status === 'error') {
        // Transient runtimeState() failure: keep previous snapshot untouched so
        // recovery does not emit a false config-update delta.
        continue
      }
      const stateText = live.runtimeState.value
      const frozenHash = epoch.frozen_context_hashes[ctxKey]
      if (stateText === null) {
        if (prev?.active) {
          delete nextDeliveredContextHashes[ctxKey]
          contextChanges.push({
            kind: 'tool_state',
            action: 'removed',
            key: live.name,
            label: live.name,
            in_frozen_prefix: frozenHash !== undefined,
          })
          nextActiveContext[ctxKey] = { ...prev, active: false }
          stateMutated = true
        }
        continue
      }
      const textHash = shortHash(stateText)
      const prevDeliveredHash = epoch.delivered_context_hashes[ctxKey]

      if (!prev) {
        nextDeliveredContextHashes[ctxKey] = textHash
        contextChanges.push({
          kind: 'tool_state',
          action: 'added',
          key: live.name,
          label: live.name,
          text: stateText,
          in_frozen_prefix: false,
        })
        nextActiveContext[ctxKey] = {
          active: true,
          kind: 'tool_state',
          label: live.name,
          text_hash: textHash,
        }
        stateMutated = true
      } else if (!prev.active) {
        if (prevDeliveredHash !== textHash) {
          nextDeliveredContextHashes[ctxKey] = textHash
          contextChanges.push({
            kind: 'tool_state',
            action: 'updated',
            key: live.name,
            label: live.name,
            text: stateText,
            in_frozen_prefix: frozenHash !== undefined,
          })
        }
        nextActiveContext[ctxKey] = {
          active: true,
          kind: 'tool_state',
          label: live.name,
          text_hash: textHash,
        }
        stateMutated = true
      } else if (textHash !== prev.text_hash) {
        nextDeliveredContextHashes[ctxKey] = textHash
        contextChanges.push({
          kind: 'tool_state',
          action: 'updated',
          key: live.name,
          label: live.name,
          text: stateText,
          in_frozen_prefix: frozenHash !== undefined,
        })
        nextActiveContext[ctxKey] = {
          active: true,
          kind: 'tool_state',
          label: live.name,
          text_hash: textHash,
        }
        stateMutated = true
      }
    }

    for (const [ctxKey, prev] of Object.entries(epoch.active_context)) {
      if (prev.kind !== 'tool_state' || !prev.active) continue
      const toolName = ctxKey.slice(CONTEXT_KEY_TOOL_STATE_PREFIX.length)
      if (liveToolsByName.has(toolName)) continue
      // Tool removal is already announced in `removed_tools`; keep delivered hash
      // intact so re-enabling with identical state avoids redundant noise.
      nextActiveContext[ctxKey] = { ...prev, active: false }
      stateMutated = true
    }

    const hasDelta =
      addedTools.length > 0 ||
      updatedTools.length > 0 ||
      removedTools.length > 0 ||
      reEnabledTools.length > 0 ||
      contextChanges.length > 0

    if (!stateMutated && !hasDelta) {
      return { nextEpoch: epoch, delta: null }
    }

    const nextEpoch: PrefixEpochSnapshot = {
      ...epoch,
      active_tools: nextActiveTools,
      delivered_tool_hashes: nextDeliveredToolHashes,
      active_context: nextActiveContext,
      delivered_context_hashes: nextDeliveredContextHashes,
    }

    if (!hasDelta) {
      return { nextEpoch, delta: null }
    }

    const delta: CapabilityDelta = {
      ...(addedTools.length > 0 ? { added_tools: addedTools } : {}),
      ...(updatedTools.length > 0 ? { updated_tools: updatedTools } : {}),
      ...(removedTools.length > 0 ? { removed_tools: removedTools } : {}),
      ...(reEnabledTools.length > 0 ? { re_enabled_tools: reEnabledTools } : {}),
      ...(contextChanges.length > 0 ? { context_changes: contextChanges } : {}),
    }

    return { nextEpoch, delta }
  })
}

const REFRESH_REASON_PRIORITY: Readonly<Record<Exclude<PrefixRefreshReason, 'init'>, number>> = {
  manual: 1,
  compression: 2,
  clear: 3,
  recovery: 4,
  model_switch: 5,
}

/**
 * Unified prompt-prefix session shared by main line, sprites, bubbles, and
 * nested bubbles.
 *
 * - Owns a pure-JSON `PrefixEpochSnapshot` that survives process restarts via
 *   `ShortTermMemory` and can be synchronously Copy-on-Write forked into child
 *   bubbles (`exportSnapshot` / `forkForBubble`).
 * - Queues external refresh requests (`requestRefresh`) and consumes them ONLY
 *   at turn boundaries (`prepareTurn`), never clearing an in-flight epoch.
 */
export class PrefixSession {
  private readonly promptBuilder: SystemPromptBuilder | null
  private readonly fallbackSystemPrompt: string
  private readonly explicitLocale: SupportedLocale | undefined
  private readonly tools: ToolRegistry
  private readonly scopeTag: string
  private readonly emitDeltas: boolean
  private readonly onEpochChange: ((epoch: PrefixEpochSnapshot) => void) | null

  private epoch: PrefixEpochSnapshot | null = null
  private lastEpochToolsHash: string | null = null
  private lastEpochPromptHash: string | null = null
  private readonly pendingRefreshReasons: Array<Exclude<PrefixRefreshReason, 'init'>> = []

  constructor(options: PrefixSessionOptions) {
    this.promptBuilder = options.promptBuilder ?? null
    this.fallbackSystemPrompt = options.fallbackSystemPrompt ?? ''
    this.explicitLocale = options.locale
    this.tools = options.tools
    this.scopeTag = options.scopeLabel ? `[${options.scopeLabel}] ` : ''
    this.emitDeltas = options.emitDeltas ?? true
    this.onEpochChange = options.onEpochChange ?? null
    if (options.initialEpoch) {
      this.restoreSnapshot(options.initialEpoch)
    }
  }

  private resolveLocale(): SupportedLocale {
    return this.promptBuilder?.promptLocale ?? this.explicitLocale ?? currentLocale()
  }

  get currentEpochId(): string | null {
    return this.epoch?.id ?? null
  }

  get currentToolsHash(): string | null {
    return this.epoch?.tools_hash ?? null
  }

  get currentPromptHash(): string | null {
    return this.epoch?.prompt_hash ?? null
  }

  get hasPendingRefresh(): boolean {
    return this.pendingRefreshReasons.length > 0
  }

  /**
   * Returns a deep-cloned pure JSON snapshot of the active epoch, or `null`
   * before the first turn locks an epoch.
   */
  exportSnapshot(): PrefixEpochSnapshot | null {
    return this.epoch ? cloneJson(this.epoch) : null
  }

  /**
   * Restores a persisted or forked `PrefixEpochSnapshot`. Invalid snapshots
   * are ignored with a warning rather than crashing startup.
   */
  restoreSnapshot(raw: unknown): boolean {
    const parsed = PrefixEpochSnapshotSchema.safeParse(raw)
    if (!parsed.success) {
      log.warn(`${this.scopeTag}Ignoring invalid persisted prefix epoch snapshot`)
      return false
    }
    const actualPromptHash = hashSystemPrompt(parsed.data.system_prompt)
    const actualToolsHash = hashToolDefinitions(parsed.data.frozen_tools)
    if (
      actualPromptHash !== parsed.data.prompt_hash ||
      actualToolsHash !== parsed.data.tools_hash
    ) {
      log.warn(
        `${this.scopeTag}Ignoring corrupted persisted prefix epoch snapshot ${parsed.data.id} ` +
          `(expected promptHash=${parsed.data.prompt_hash} toolsHash=${parsed.data.tools_hash}, ` +
          `got promptHash=${actualPromptHash} toolsHash=${actualToolsHash})`,
      )
      return false
    }
    this.epoch = cloneJson(parsed.data)
    this.lastEpochToolsHash = this.epoch.tools_hash
    this.lastEpochPromptHash = this.epoch.prompt_hash
    return true
  }

  /**
   * Returns the currently frozen system prompt without mutating or rebuilding
   * an active epoch. Falls back to live prompt generation only before the first
   * epoch has been locked.
   */
  currentFrozenSystemPrompt(): string {
    if (this.epoch !== null) {
      return this.epoch.system_prompt
    }
    return this.promptBuilder ? this.promptBuilder.build() : this.fallbackSystemPrompt
  }

  /**
   * Schedules a prefix epoch rotation for the next `prepareTurn()` boundary.
   * Never clears the active epoch mid-turn so in-flight tool execution,
   * disabled-tool interception, and `full` bubble forks stay consistent.
   */
  requestRefresh(reason: Exclude<PrefixRefreshReason, 'init'>): void {
    this.pendingRefreshReasons.push(reason)
  }

  /**
   * Prepares `(systemPrompt, toolDefs, epochId)` for the upcoming LLM turn.
   * Consumes queued refresh requests at this turn boundary; otherwise returns
   * the byte-identical frozen prefix and (when `emitDeltas` is `true`) computes
   * any steady-state `CapabilityDelta`.
   */
  prepareTurn(options: { modelHasVision?: boolean } = {}): PreparedTurnPrefix {
    const locale = this.resolveLocale()
    const requestedVision = options.modelHasVision ?? true
    const refreshReason = this.consumePendingRefreshReason()

    return withLocale(locale, () => {
      if (refreshReason !== null) {
        return this.rotateEpoch(refreshReason, locale, requestedVision)
      }
      if (this.epoch === null) {
        return this.rotateEpoch('init', locale, requestedVision)
      }
      if (this.epoch.locale !== locale) {
        return this.rotateEpoch('manual', locale, requestedVision)
      }
      if (this.epoch.model_has_vision !== requestedVision) {
        return this.rotateEpoch('model_switch', locale, requestedVision)
      }

      const verifiedToolsHash = hashToolDefinitions(this.epoch.frozen_tools)
      const verifiedPromptHash = hashSystemPrompt(this.epoch.system_prompt)
      if (
        verifiedToolsHash !== this.epoch.tools_hash ||
        verifiedPromptHash !== this.epoch.prompt_hash
      ) {
        log.warn(
          `${this.scopeTag}Prompt prefix drift detected within epoch ${this.epoch.id} ` +
            `(expected toolsHash=${this.epoch.tools_hash} promptHash=${this.epoch.prompt_hash}, ` +
            `got toolsHash=${verifiedToolsHash} promptHash=${verifiedPromptHash})`,
        )
      }

      let deltaMessage: WireMessage | null = null
      if (this.emitDeltas) {
        const liveInstructions = this.promptBuilder
          ? this.promptBuilder.resolvePromptInstructionEntries()
          : []
        const { nextEpoch, delta } = diffPrefixEpoch(this.epoch, this.tools, liveInstructions)
        if (nextEpoch !== this.epoch) {
          this.epoch = nextEpoch
          this.notifyEpochChanged(nextEpoch)
        }
        if (delta !== null) {
          const frozenNames = new Set(this.epoch.frozen_tools.map((spec) => spec.name))
          const content = formatCapabilityDelta(
            delta,
            'text_fallback',
            this.epoch.locale,
            frozenNames,
          )
          if (content) {
            deltaMessage = {
              role: 'user',
              content,
              source: 'capability_change',
              prefix_epoch_id: this.epoch.id,
              capability_delta: delta,
            }
          }
        }
      }

      return {
        systemPrompt: this.epoch.system_prompt,
        toolDefs: this.epoch.frozen_tools.map((spec) => cloneJson(spec)),
        epochId: this.epoch.id,
        locale: this.epoch.locale,
        toolsHash: this.epoch.tools_hash,
        promptHash: this.epoch.prompt_hash,
        deltaMessage,
        refreshed: false,
      }
    })
  }

  /**
   * Checks whether `name` was known in the active prefix epoch (frozen or
   * enabled earlier in this epoch) and has since been unregistered. Returns a
   * localized error string when so, or `null` otherwise.
   */
  resolveDisabledTool(name: string): string | null {
    if (this.tools.has(name)) return null
    if (!this.epoch) return null
    const known =
      Object.prototype.hasOwnProperty.call(this.epoch.active_tools, name) ||
      this.epoch.frozen_tools.some((spec) => spec.name === name)
    if (!known) return null
    return withLocale(this.epoch.locale, () => tr('prefix.tool_disabled_error', { name }))
  }

  /**
   * Synchronously captures a CoW `PrefixEpochSnapshot` suitable for inheriting
   * into a newly spawned `full`-mode bubble on a compatible model. Returns
   * `null` when no active epoch exists or the target model's vision capability
   * differs.
   */
  captureInheritedEpoch(options: { modelHasVision?: boolean } = {}): PrefixEpochSnapshot | null {
    if (!this.epoch) return null
    const targetVision = options.modelHasVision ?? true
    if (this.epoch.model_has_vision !== targetVision) return null
    return cloneJson(this.epoch)
  }

  /**
   * Synchronously forks a child `PrefixSession` for a bubble.
   *
   * - `inheritParentEpoch: true` (and compatible `modelHasVision` / `!hideIntercepted`):
   *   clones the parent's current pure-JSON `PrefixEpoch` verbatim so turn 1
   *   reuses the parent's KV cache with zero async races.
   * - Otherwise: returns an isolated `PrefixSession` that locks a fresh UUID
   *   epoch from the bubble's live `tools` on turn 1.
   */
  forkForBubble(options: ForkBubbleSessionOptions): PrefixSession {
    const modelHasVision = options.modelHasVision ?? true
    const inherited =
      options.inheritParentEpoch && !options.hideIntercepted
        ? this.captureInheritedEpoch({ modelHasVision })
        : null
    return new PrefixSession({
      promptBuilder: this.promptBuilder,
      fallbackSystemPrompt: this.fallbackSystemPrompt,
      locale: this.resolveLocale(),
      tools: options.tools,
      scopeLabel: options.scopeLabel,
      emitDeltas: false,
      initialEpoch: inherited,
    })
  }

  private consumePendingRefreshReason(): Exclude<PrefixRefreshReason, 'init'> | null {
    if (this.pendingRefreshReasons.length === 0) return null
    let chosen = this.pendingRefreshReasons[0]!
    let bestPriority = REFRESH_REASON_PRIORITY[chosen]
    for (let i = 1; i < this.pendingRefreshReasons.length; i += 1) {
      const candidate = this.pendingRefreshReasons[i]!
      const priority = REFRESH_REASON_PRIORITY[candidate]
      if (priority >= bestPriority) {
        chosen = candidate
        bestPriority = priority
      }
    }
    this.pendingRefreshReasons.length = 0
    return chosen
  }

  private rotateEpoch(
    reason: PrefixRefreshReason,
    locale: SupportedLocale,
    modelHasVision: boolean,
  ): PreparedTurnPrefix {
    if (reason !== 'init') {
      this.promptBuilder?.refresh()
      if (this.epoch !== null) {
        this.lastEpochToolsHash = this.epoch.tools_hash
        this.lastEpochPromptHash = this.epoch.prompt_hash
      }
    }

    const doc = this.promptBuilder ? this.promptBuilder.buildDocument() : null
    const nextEpoch = lockPrefixEpoch({
      locale,
      modelHasVision,
      basePrompt: doc ? doc.prompt : this.fallbackSystemPrompt,
      liveInstructions: doc ? doc.instructions : [],
      ...(doc ? { staticPromptHash: doc.staticPromptHash } : {}),
      tools: this.tools,
      includeToolState: this.promptBuilder !== null,
    })

    this.epoch = nextEpoch
    this.notifyEpochChanged(nextEpoch)

    if (reason === 'init') {
      log.info(
        `${this.scopeTag}Prompt prefix locked (reason=init, epoch=${nextEpoch.id}, ` +
          `tools=${nextEpoch.frozen_tools.length}, toolsHash=${nextEpoch.tools_hash}, promptHash=${nextEpoch.prompt_hash})`,
      )
    } else if (
      nextEpoch.tools_hash !== this.lastEpochToolsHash ||
      nextEpoch.prompt_hash !== this.lastEpochPromptHash
    ) {
      log.info(
        `${this.scopeTag}Prompt prefix refreshed (reason=${reason}, epoch=${nextEpoch.id}, ` +
          `tools=${nextEpoch.frozen_tools.length}, toolsHash=${nextEpoch.tools_hash}, promptHash=${nextEpoch.prompt_hash})`,
      )
    } else {
      log.debug(
        `${this.scopeTag}Prompt prefix epoch rotated with unchanged hashes ` +
          `(reason=${reason}, epoch=${nextEpoch.id}, tools=${nextEpoch.frozen_tools.length}, ` +
          `toolsHash=${nextEpoch.tools_hash}, promptHash=${nextEpoch.prompt_hash})`,
      )
    }

    return {
      systemPrompt: nextEpoch.system_prompt,
      toolDefs: nextEpoch.frozen_tools.map((spec) => cloneJson(spec)),
      epochId: nextEpoch.id,
      locale: nextEpoch.locale,
      toolsHash: nextEpoch.tools_hash,
      promptHash: nextEpoch.prompt_hash,
      deltaMessage: null,
      refreshed: true,
    }
  }

  private notifyEpochChanged(epoch: PrefixEpochSnapshot): void {
    if (!this.onEpochChange) return
    try {
      this.onEpochChange(cloneJson(epoch))
    } catch (err) {
      log.warn(`${this.scopeTag}Failed to persist prefix epoch ${epoch.id}:`, err)
    }
  }
}
