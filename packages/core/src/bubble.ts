import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from './brain.js'
import type { IncomingAttachment, IncomingEvent } from './incomingContent.js'
import type { InboundInterceptor } from './inboxWatcher.js'
import {
  cleanupBubbleWorkspace,
  cleanupOrphanedBubbleWorkspaces,
  normalizeBubbleWorkspaceMode,
  type BubbleWorkspaceMode,
} from './bubbleWorkspace.js'
import { atomicWriteJsonSync, readJsonFileSync } from './jsonPersistence.js'
import { getLogger } from './logger.js'
import { normalizeMemoryTreeNode } from './memoryTree.js'
import { cleanupIncompleteToolCalls, type MemoryTreeNode, type PinnedItem } from './shortTerm.js'

const log = getLogger('core.bubble')

/** Deepest supported bubble nesting: first-level bubbles are depth 1. */
export const BUBBLE_MAX_DEPTH = 2

export type BubbleRunStatus =
  'running' | 'waiting' | 'done' | 'error' | 'cancelled' | 'timeout' | 'interrupted' | 'promoted'

const BUBBLE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'waiting',
  'done',
  'error',
  'cancelled',
  'timeout',
  'interrupted',
  'promoted',
])

const TERMINAL_EVENT_KINDS: Partial<Record<BubbleRunStatus, BubbleEventKind>> = {
  done: 'done',
  timeout: 'timeout',
  error: 'error',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
  promoted: 'promoted',
}

/**
 * Why a bubble stopped with `status='timeout'`: the cycle budget, its
 * wall-clock deadline, or its cumulative input-token budget. Empty on bubbles
 * that did not stop through one of those paths.
 */
export type BubbleStopReason = '' | 'cycle_limit' | 'wall_clock' | 'max_input_tokens'

/**
 * How a bubble assembles its initial context:
 * - `full`: the complete main-thread short-term memory, preserving its prefix cache.
 * - `participant`: pinned items plus the message slices related to one participant.
 * - `fresh`: pinned items only, with intercepted tools hidden from the schema.
 */
export type BubbleContextMode = 'full' | 'participant' | 'fresh'

const BUBBLE_CONTEXT_MODES: ReadonlySet<string> = new Set(['full', 'participant', 'fresh'])

/** One deliverable a bubble reports through `bubble_done(artifacts=[...])`. */
export interface BubbleArtifact {
  path: string
  kind?: string
  description?: string
}

/** Version of the on-disk bubble snapshot written by `BubbleStore.saveSnapshot`. */
export const BUBBLE_SNAPSHOT_VERSION = 1

/**
 * Token usage accumulated by one bubble over its whole lifetime, including
 * resumed runs and the summary/vision calls made on its behalf.
 */
export interface BubbleTokenUsage {
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
}

/** Live step a bubble is on, so the parent and the admin UI can show progress. */
export type BubbleActivity = 'idle' | 'thinking' | 'summarizing' | 'waiting' | `tool:${string}`

/**
 * Lifecycle transitions an admin observer can follow without polling. The
 * `bubble` field is a `bubbleToDict` snapshot, so an event is self-contained.
 */
export type BubbleEventKind =
  | 'spawned'
  | 'activity'
  | 'checkpoint'
  | 'waiting'
  | 'resumed'
  | 'done'
  | 'timeout'
  | 'error'
  | 'cancelled'
  | 'interrupted'
  | 'promoted'

/** Scope of a bubble event; `subconscious` is a silent mode bubble. */
export type BubbleEventScope = 'bubbles' | 'subconscious'

export interface BubbleLifecycleEvent {
  kind: BubbleEventKind
  ts: string
  scope: BubbleEventScope
  bubble: Record<string, unknown>
  detail?: Record<string, unknown>
}

export type BubbleLifecycleListener = (event: BubbleLifecycleEvent) => void

export function emptyBubbleTokenUsage(): BubbleTokenUsage {
  return { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 }
}

function usageCount(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
}

/**
 * Versioned on-disk form of one bubble. It carries everything a resumed run
 * needs after a process restart: metadata, the fork, the compressed memory tree
 * and the surviving context. Subconscious bubbles are never written to disk.
 */
export interface BubbleSnapshotRecord {
  version: number
  id: string
  goal: string
  provider: string
  model: string
  thinking: boolean
  status: BubbleRunStatus
  /** Sprite this bubble was promoted into; empty for ordinary bubbles. */
  promoted_sprite_id: string
  /** Wall-clock hard limit for one run, in seconds; `null` when unlimited. */
  timeout_seconds: number | null
  /** Explicit thinking effort of this bubble; `null` inherits the parent. */
  thinking_effort: string | null
  /** Cumulative input-token soft limit; `null` when unlimited. */
  max_input_tokens: number | null
  /** Reason recorded when `status` became `timeout`. */
  stop_reason: BubbleStopReason
  mode: string
  fresh_start: boolean
  context_mode: BubbleContextMode
  context_files: string[]
  output_schema: Record<string, unknown> | null
  artifacts: BubbleArtifact[]
  /** Bubble that spawned this one; `null` for a bubble started by the main line. */
  parent_id: string | null
  /** Root of this bubble's tree: its own id for a top-level bubble. */
  root_id: string
  /** Nesting depth; the main line is 0, first-level bubbles are 1. */
  depth: number
  /** Workspace isolation mode; `shared` is the pre-existing behavior. */
  workspace_mode: BubbleWorkspaceMode
  workspace_path: string
  workspace_branch: string
  /** Baseline commit and repository of a worktree; empty for other modes. */
  workspace_base: string
  workspace_repo: string
  /** Latest Git change summary captured when the bubble ended. */
  workspace_diff_stat: string
  max_cycles: number
  initial_max_cycles: number
  cycles_used: number
  participant_id: string
  conversation_id: string
  handoff_transparency: boolean
  /** Whether the participant was told the bubble took over and still owes an end notice. */
  handoff_notice_active: boolean
  palaces: string[]
  palace_tags: string[]
  created_at: string
  finished_at: string | null
  partial_results: string[]
  checkpoint_count: number
  resume_count: number
  last_resumed_at: string | null
  result: string
  error: string
  token_usage: BubbleTokenUsage
  activity: BubbleActivity
  last_activity: BubbleActivity
  forked_context: WireMessage[]
  forked_tree: MemoryTreeNode[]
  stm_compressed: boolean
  compressed_context: WireMessage[] | null
  inner_messages: WireMessage[]
  pinned_items: PinnedItem[]
  owner_instructions: string[]
  avg_cycle_ms: number | null
}

function snapshotString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function snapshotBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function snapshotInteger(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback
}

function snapshotDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** Positive finite seconds/milliseconds from a snapshot, `null` for anything else. */
function snapshotPositiveNumber(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function snapshotPositiveInteger(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

function snapshotStopReason(value: unknown): BubbleStopReason {
  return value === 'cycle_limit' || value === 'wall_clock' || value === 'max_input_tokens'
    ? value
    : ''
}

function snapshotStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item ?? '')) : []
}

function snapshotContextMode(value: unknown, freshStart: boolean): BubbleContextMode {
  const mode = typeof value === 'string' ? value : ''
  if (BUBBLE_CONTEXT_MODES.has(mode)) return mode as BubbleContextMode
  return freshStart ? 'fresh' : 'full'
}

/** Keeps only well-formed artifact entries and trims their string fields. */
export function normalizeBubbleArtifacts(value: unknown): BubbleArtifact[] {
  if (!Array.isArray(value)) return []
  const artifacts: BubbleArtifact[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const artifactPath = typeof rec['path'] === 'string' ? rec['path'].trim() : ''
    if (!artifactPath) continue
    const kind = typeof rec['kind'] === 'string' ? rec['kind'].trim() : ''
    const description = typeof rec['description'] === 'string' ? rec['description'].trim() : ''
    artifacts.push({
      path: artifactPath,
      ...(kind ? { kind } : {}),
      ...(description ? { description } : {}),
    })
  }
  return artifacts
}

/** Paths recorded for `context_files`; duplicates and blank entries are dropped. */
export function normalizeBubbleContextFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const files: string[] = []
  for (const raw of value) {
    const file = typeof raw === 'string' ? raw.trim() : ''
    if (file && !files.includes(file)) files.push(file)
  }
  return files
}

/** A JSON Schema must be a plain, non-array object. */
export function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalizes a persisted output schema, returning `null` for anything invalid. */
export function normalizeBubbleOutputSchema(value: unknown): Record<string, unknown> | null {
  return isPlainSchemaObject(value) ? value : null
}

/**
 * One structural violation found by the lightweight JSON Schema validator.
 * The message is localized by the caller, which keeps catalog text out of the
 * pure validation layer.
 */
export interface BubbleSchemaError {
  path: string
  code:
    | 'type'
    | 'required'
    | 'enum'
    | 'additional_property'
    | 'min_length'
    | 'max_length'
    | 'minimum'
    | 'maximum'
    | 'min_items'
    | 'max_items'
    | 'pattern'
  expected?: string
  actual?: string
  limit?: number
  value?: string
}

function jsonValueType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer'
  return typeof value
}

function matchesSchemaType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return isPlainSchemaObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

function deepEqualJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => deepEqualJson(item, right[index]))
    )
  }
  if (isPlainSchemaObject(left) && isPlainSchemaObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => key in right && deepEqualJson(left[key], right[key]))
    )
  }
  return false
}

function schemaPath(base: string, key: string | number): string {
  if (typeof key === 'number') return `${base}[${key}]`
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${base}.${key}`
    : `${base}[${JSON.stringify(key)}]`
}

/**
 * Validates a parsed JSON value against the JSON Schema subset bubbles use for
 * structured delivery: `type`, `required`, `properties`, `items`, `enum`,
 * `additionalProperties`, string/number/array limits, and nested combinations.
 * Unsupported keywords are ignored rather than rejecting a valid result.
 */
export function validateBubbleJsonSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path = '$',
): BubbleSchemaError[] {
  const errors: BubbleSchemaError[] = []
  validateSchemaNode(schema, value, path, errors)
  return errors
}

function validateSchemaNode(
  schema: unknown,
  value: unknown,
  path: string,
  errors: BubbleSchemaError[],
): void {
  if (!isPlainSchemaObject(schema)) return

  const rawType = schema['type']
  const types = Array.isArray(rawType)
    ? rawType.filter((item): item is string => typeof item === 'string')
    : typeof rawType === 'string'
      ? [rawType]
      : []
  if (types.length > 0 && !types.some((type) => matchesSchemaType(value, type))) {
    errors.push({
      path,
      code: 'type',
      expected: types.join(' | '),
      actual: jsonValueType(value),
    })
    return
  }

  const enumValues = schema['enum']
  if (
    Array.isArray(enumValues) &&
    !enumValues.some((candidate) => deepEqualJson(candidate, value))
  ) {
    errors.push({
      path,
      code: 'enum',
      value: enumValues.map((candidate) => JSON.stringify(candidate)).join(', '),
    })
  }
  if ('const' in schema && !deepEqualJson(schema['const'], value)) {
    errors.push({
      path,
      code: 'enum',
      value: JSON.stringify(schema['const']),
    })
  }

  if (typeof value === 'string') {
    const minLength = Number(schema['minLength'])
    if (Number.isFinite(minLength) && value.length < minLength) {
      errors.push({ path, code: 'min_length', limit: minLength })
    }
    const maxLength = Number(schema['maxLength'])
    if (Number.isFinite(maxLength) && value.length > maxLength) {
      errors.push({ path, code: 'max_length', limit: maxLength })
    }
    const pattern = schema['pattern']
    if (typeof pattern === 'string' && pattern) {
      try {
        if (!new RegExp(pattern).test(value)) {
          errors.push({ path, code: 'pattern', value: pattern })
        }
      } catch {
        // An invalid pattern is a schema authoring error; ignore it.
      }
    }
  }

  if (typeof value === 'number') {
    const minimum = Number(schema['minimum'])
    if (Number.isFinite(minimum) && value < minimum) {
      errors.push({ path, code: 'minimum', limit: minimum })
    }
    const maximum = Number(schema['maximum'])
    if (Number.isFinite(maximum) && value > maximum) {
      errors.push({ path, code: 'maximum', limit: maximum })
    }
  }

  if (Array.isArray(value)) {
    const minItems = Number(schema['minItems'])
    if (Number.isFinite(minItems) && value.length < minItems) {
      errors.push({ path, code: 'min_items', limit: minItems })
    }
    const maxItems = Number(schema['maxItems'])
    if (Number.isFinite(maxItems) && value.length > maxItems) {
      errors.push({ path, code: 'max_items', limit: maxItems })
    }
    const items = schema['items']
    if (Array.isArray(items)) {
      items.forEach((itemSchema, index) => {
        if (index < value.length) {
          validateSchemaNode(itemSchema, value[index], schemaPath(path, index), errors)
        }
      })
    } else if (isPlainSchemaObject(items)) {
      value.forEach((item, index) => {
        validateSchemaNode(items, item, schemaPath(path, index), errors)
      })
    }
  }

  if (isPlainSchemaObject(value)) {
    const required = schema['required']
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key !== 'string') continue
        if (!(key in value)) {
          errors.push({
            path: schemaPath(path, key),
            code: 'required',
            expected: key,
          })
        }
      }
    }
    const properties = isPlainSchemaObject(schema['properties']) ? schema['properties'] : {}
    const additional = schema['additionalProperties']
    for (const [key, item] of Object.entries(value)) {
      const propertySchema = properties[key]
      if (propertySchema !== undefined) {
        validateSchemaNode(propertySchema, item, schemaPath(path, key), errors)
        continue
      }
      if (additional === false) {
        errors.push({
          path: schemaPath(path, key),
          code: 'additional_property',
          expected: key,
        })
        continue
      }
      if (isPlainSchemaObject(additional)) {
        validateSchemaNode(additional, item, schemaPath(path, key), errors)
      }
    }
  }
}

const WIRE_MESSAGE_ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool'])

function snapshotMessages(value: unknown): WireMessage[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is WireMessage => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    return WIRE_MESSAGE_ROLES.has(String((item as Record<string, unknown>)['role'] ?? ''))
  })
}

function snapshotTreeNodes(value: unknown): MemoryTreeNode[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    )
    .map((item) => normalizeMemoryTreeNode(item))
}

function snapshotPinnedItems(value: unknown): PinnedItem[] {
  if (!Array.isArray(value)) return []
  const items: PinnedItem[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const pinId = snapshotString(rec['pin_id'])
    if (!pinId) continue
    items.push({
      pin_id: pinId,
      label: snapshotString(rec['label']),
      content: snapshotString(rec['content']),
      ...(typeof rec['file_path'] === 'string' ? { file_path: rec['file_path'] } : {}),
      created_at: snapshotString(rec['created_at'], new Date(0).toISOString()),
      ...(typeof rec['system_managed'] === 'boolean'
        ? { system_managed: rec['system_managed'] }
        : {}),
    })
  }
  return items
}

function snapshotTokenUsage(value: unknown): BubbleTokenUsage {
  const usage = emptyBubbleTokenUsage()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return usage
  const rec = value as Record<string, unknown>
  usage.input_tokens = usageCount(rec['input_tokens'])
  usage.output_tokens = usageCount(rec['output_tokens'])
  usage.cached_tokens = usageCount(rec['cached_tokens'])
  usage.reasoning_tokens = Math.min(usage.output_tokens, usageCount(rec['reasoning_tokens']))
  return usage
}

function snapshotActivity(value: unknown): BubbleActivity {
  return typeof value === 'string' && value ? (value as BubbleActivity) : 'idle'
}

/** Serializes a bubble into the versioned snapshot record written to disk. */
export function bubbleToSnapshotRecord(bubble: Bubble): BubbleSnapshotRecord {
  return {
    version: BUBBLE_SNAPSHOT_VERSION,
    id: bubble.id,
    goal: bubble.goal,
    provider: bubble.provider,
    model: bubble.model,
    thinking: bubble.thinking,
    status: bubble.status,
    promoted_sprite_id: bubble.promoted_sprite_id,
    timeout_seconds: bubble.timeout_seconds,
    thinking_effort: bubble.thinking_effort,
    max_input_tokens: bubble.max_input_tokens,
    stop_reason: bubble.stop_reason,
    mode: bubble.mode,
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
    workspace_base: bubble.workspace_base,
    workspace_repo: bubble.workspace_repo,
    workspace_diff_stat: bubble.workspace_diff_stat,
    max_cycles: bubble.max_cycles,
    initial_max_cycles: bubble.initial_max_cycles,
    cycles_used: bubble.cycles_used,
    participant_id: bubble.participant_id,
    conversation_id: bubble.conversation_id,
    handoff_transparency: bubble.handoff_transparency,
    handoff_notice_active: bubble.handoff_notice_active,
    palaces: [...bubble.palaces],
    palace_tags: [...bubble.palace_tags],
    created_at: bubble.created_at.toISOString(),
    finished_at: bubble.finished_at ? bubble.finished_at.toISOString() : null,
    partial_results: [...bubble.partial_results],
    checkpoint_count: bubble.checkpoint_count,
    resume_count: bubble.resume_count,
    last_resumed_at: bubble.last_resumed_at ? bubble.last_resumed_at.toISOString() : null,
    result: bubble.result,
    error: bubble.error,
    token_usage: { ...bubble.token_usage },
    activity: bubble.activity,
    last_activity: bubble.last_activity,
    forked_context: bubble.forked_context,
    forked_tree: bubble.forked_tree,
    stm_compressed: bubble.stm_compressed,
    compressed_context: bubble.compressed_context,
    inner_messages: bubble.inner_messages,
    pinned_items: bubble.pinned_items,
    owner_instructions: [...bubble.owner_instructions],
    avg_cycle_ms: bubble.avg_cycle_ms,
  }
}

/**
 * Rebuilds a bubble from a snapshot record. Returns `null` for an unknown
 * version or a record that lacks the identifiers a resume needs.
 */
export function bubbleFromSnapshotRecord(raw: unknown): Bubble | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec['version'] !== BUBBLE_SNAPSHOT_VERSION) return null
  const id = snapshotString(rec['id']).trim()
  if (!id) return null
  const status = snapshotString(rec['status'])
  if (!BUBBLE_RUN_STATUSES.has(status)) return null

  const maxCycles = Math.max(1, snapshotInteger(rec['max_cycles'], 10))
  const freshStart = snapshotBoolean(rec['fresh_start'], false)
  const rawDepth = Number(rec['depth'])
  const depth = Number.isInteger(rawDepth) && rawDepth >= 1 ? rawDepth : 1
  const parentIdRaw = snapshotString(rec['parent_id']).trim()
  const bubble = new Bubble({
    id,
    goal: snapshotString(rec['goal']),
    forkedContext: snapshotMessages(rec['forked_context']),
    contextMode: snapshotContextMode(rec['context_mode'], freshStart),
    contextFiles: normalizeBubbleContextFiles(rec['context_files']),
    outputSchema: normalizeBubbleOutputSchema(rec['output_schema']),
    maxCycles,
    provider: snapshotString(rec['provider']),
    model: snapshotString(rec['model']),
    thinking: snapshotBoolean(rec['thinking'], true),
    timeoutSeconds: snapshotPositiveNumber(rec['timeout_seconds']),
    thinkingEffort: snapshotString(rec['thinking_effort']).trim() || null,
    maxInputTokens: snapshotPositiveInteger(rec['max_input_tokens']),
    mode: snapshotString(rec['mode']),
    parentId: parentIdRaw || null,
    rootId: snapshotString(rec['root_id']).trim() || id,
    depth,
    workspaceMode: normalizeBubbleWorkspaceMode(rec['workspace_mode']),
    workspacePath: snapshotString(rec['workspace_path']),
    workspaceBranch: snapshotString(rec['workspace_branch']),
    workspaceBase: snapshotString(rec['workspace_base']),
    workspaceRepo: snapshotString(rec['workspace_repo']),
    createdAt: snapshotDate(rec['created_at']) ?? new Date(),
  })
  bubble.status = status as BubbleRunStatus
  bubble.promoted_sprite_id = snapshotString(rec['promoted_sprite_id'])
  bubble.stop_reason = snapshotStopReason(rec['stop_reason'])
  bubble.initial_max_cycles = Math.max(1, snapshotInteger(rec['initial_max_cycles'], maxCycles))
  bubble.cycles_used = snapshotInteger(rec['cycles_used'], 0)
  bubble.fresh_start = freshStart
  bubble.workspace_diff_stat = snapshotString(rec['workspace_diff_stat'])
  bubble.artifacts = normalizeBubbleArtifacts(rec['artifacts'])
  bubble.participant_id = snapshotString(rec['participant_id'])
  bubble.conversation_id = snapshotString(rec['conversation_id'])
  bubble.handoff_transparency = snapshotBoolean(rec['handoff_transparency'], false)
  bubble.handoff_notice_active = snapshotBoolean(rec['handoff_notice_active'], false)
  bubble.palaces = snapshotStringArray(rec['palaces'])
  bubble.palace_tags = snapshotStringArray(rec['palace_tags'])
  bubble.finished_at = snapshotDate(rec['finished_at'])
  bubble.partial_results = snapshotStringArray(rec['partial_results'])
  bubble.checkpoint_count = snapshotInteger(rec['checkpoint_count'], 0)
  bubble.resume_count = snapshotInteger(rec['resume_count'], 0)
  bubble.last_resumed_at = snapshotDate(rec['last_resumed_at'])
  bubble.result = snapshotString(rec['result'])
  bubble.error = snapshotString(rec['error'])
  bubble.token_usage = snapshotTokenUsage(rec['token_usage'])
  bubble.activity = snapshotActivity(rec['activity'])
  bubble.last_activity = snapshotActivity(rec['last_activity'])
  bubble.forked_tree = snapshotTreeNodes(rec['forked_tree'])
  bubble.stm_compressed = snapshotBoolean(rec['stm_compressed'], false)
  const compressed = rec['compressed_context']
  bubble.compressed_context = Array.isArray(compressed) ? snapshotMessages(compressed) : null
  bubble.inner_messages = snapshotMessages(rec['inner_messages'])
  bubble.pinned_items = snapshotPinnedItems(rec['pinned_items'])
  bubble.owner_instructions = snapshotStringArray(rec['owner_instructions'])
  const avgCycleMs = rec['avg_cycle_ms']
  bubble.avg_cycle_ms =
    typeof avgCycleMs === 'number' && Number.isFinite(avgCycleMs) && avgCycleMs >= 0
      ? avgCycleMs
      : null
  return bubble
}

/** Live budget controls of a bubble whose loop is running. */
export interface BubbleLoopControl {
  /** Re-arms the wall-clock budget from now; `null` removes it. */
  setWallClock(seconds: number | null): void
  /** Applies a new cycle budget; returns the value actually applied. */
  setMaxCycles(max: number): number
  /** Seconds left before the wall-clock deadline, or `null` without a budget. */
  remainingSeconds(): number | null
  /** Seconds one cycle is currently estimated to take. */
  estimatedCycleSeconds(): number
}

export type BubbleInboxItem =
  | { kind: 'inbound_event'; event: IncomingEvent }
  | {
      kind: 'bubble_message'
      sender_id: string
      message: string
      /**
       * Set when the runtime that owns this bubble (the main line, the parent
       * bubble, or the hosting sprite) sent the message. Such a message is a
       * standing instruction: it is pinned so a compression cannot drop it.
       */
      owner?: boolean
      /** Conversation the sender named, for a reply that has to stay in it. */
      conversation_id?: string | null
      /** Attachments the sender passed along with the message. */
      attachments?: IncomingAttachment[]
    }

export interface PalaceInjectionRecord {
  palaces: string[]
  tags: string[]
  critical_skills: string[]
  related_skills: string[]
  recalled: Array<{
    id: string
    category: string
    content: string
    metadata?: Record<string, unknown>
  }>
}

function formatBubbleTimestampId(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yy = String(date.getFullYear()).slice(-2)
  return `bbl_${yy}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * Stateful Bubble execution record matching Python `src/coworker/agent/bubble.py`.
 */
export class Bubble {
  readonly id: string
  readonly goal: string
  provider: string
  model: string
  /** Whether the bubble was created with extended thinking enabled. */
  thinking: boolean
  /** Explicit thinking-effort level, or `null` to inherit the parent brain. */
  thinking_effort: string | null = null
  /** Wall-clock hard limit for one run in seconds, or `null` for no limit. */
  timeout_seconds: number | null = null
  /** Cumulative input-token soft limit, or `null` for no limit. */
  max_input_tokens: number | null = null
  /** Why a `timeout` run stopped; empty for other terminal states. */
  stop_reason: BubbleStopReason = ''
  status: BubbleRunStatus = 'running'
  /** Sprite id this bubble was promoted into; empty until `bubble_promote`. */
  promoted_sprite_id = ''
  /**
   * Keep an isolated workspace when the run winds down for a promotion, even
   * when it is empty or the bubble would otherwise be treated as cancelled.
   */
  preserve_workspace = false
  /** A promoted bubble reports through the promotion tool, not a merge message. */
  suppress_auto_merge = false
  /** Status the last `resume()` restarted from, for an accurate resume notice. */
  previous_status: BubbleRunStatus | null = null
  mode: string
  /**
   * Whether the bubble started from a fresh context (`bubble_spawn(
   * fresh_start=true)`). A forked bubble keeps the parent's prompt and tool
   * schemas byte-identical to reuse its prefix cache, so only a fresh bubble
   * hides intercepted tools.
   */
  fresh_start = false
  /** How the initial context was assembled; see `BubbleContextMode`. */
  context_mode: BubbleContextMode = 'full'
  /** Workspace-relative or absolute files injected as system context at creation. */
  context_files: string[] = []
  /** Optional JSON Schema the final `bubble_done(result=...)` must satisfy. */
  output_schema: Record<string, unknown> | null = null
  /** Deliverables reported by the final `bubble_done`. */
  artifacts: BubbleArtifact[] = []
  /**
   * Bubble that spawned this one. `null` for a bubble the main line created,
   * which keeps top-level bubbles indistinguishable from the pre-tree model.
   */
  parent_id: string | null = null
  /** Root of the bubble tree; a top-level bubble is its own root. */
  root_id: string
  /** Nesting depth: first-level bubbles are 1, their children are 2 (the cap). */
  depth = 1
  /** Workspace isolation mode chosen at spawn time. */
  workspace_mode: BubbleWorkspaceMode = 'shared'
  /** Effective root of this bubble's file and code tools. */
  workspace_path = ''
  /** Git branch of a `worktree` workspace; empty for other modes. */
  workspace_branch = ''
  /** Baseline commit and repository of a `worktree` workspace. */
  workspace_base = ''
  workspace_repo = ''
  /** Change summary captured when the bubble ended. */
  workspace_diff_stat = ''
  token_usage: BubbleTokenUsage = emptyBubbleTokenUsage()
  /** What the bubble is doing right now; reset to `idle` when it ends. */
  activity: BubbleActivity = 'idle'
  /**
   * The last step the bubble actually reached. Unlike `activity`, it is kept
   * when the bubble goes idle or terminates, so a failed, cancelled, or timed
   * out bubble still reports where it stopped.
   */
  last_activity: BubbleActivity = 'idle'
  forked_context: WireMessage[]
  forked_tree: MemoryTreeNode[]
  /**
   * Whether the bubble's own short-term memory has compressed. Once true, the
   * live primary no longer starts with `forked_context`, so a resume restores
   * `compressed_context` instead of appending `inner_messages` to the old fork.
   */
  stm_compressed = false
  /**
   * The bubble's full primary memory at the end of a run that compressed it,
   * including the surviving messages and any reinjected identity pin. Kept in
   * memory for the timeout-resume path of this milestone.
   */
  compressed_context: WireMessage[] | null = null
  inner_messages: WireMessage[] = []
  result = ''
  error = ''
  max_cycles: number
  initial_max_cycles: number
  cycles_used = 0
  participant_id = ''
  conversation_id = ''
  handoff_transparency = false
  handoff_notice_active = false
  palaces: string[] = []
  palace_tags: string[] = []
  palace_injection: PalaceInjectionRecord | null = null
  created_at: Date
  finished_at: Date | null = null
  partial_results: string[] = []
  checkpoint_count = 0
  resume_count = 0
  last_resumed_at: Date | null = null
  pinned_items: PinnedItem[] = []
  /**
   * Every instruction the owning runtime sent, oldest first. It is the source
   * of the `bubble_instructions` pin, which keeps these instructions visible
   * after the bubble compresses its own memory.
   */
  owner_instructions: string[] = []
  /**
   * Smoothed duration of one working cycle (think plus tools, without waits),
   * or `null` before the bubble has completed a cycle. The wall-clock
   * reminders use it to tell how many cycles the remaining budget still allows.
   */
  avg_cycle_ms: number | null = null
  /** Wall-clock reminders (0-2) already sent against the current budget window. */
  wall_clock_reminders = 0
  /**
   * Set when a promotion handed the bound participant's conversation over to
   * the new sprite: the participant is told who answers now, not that the
   * bubble's work ended.
   */
  participant_transferred = false
  /** Set by the loop while it runs, so `bubble_control` can adjust live budgets. */
  loop_control: BubbleLoopControl | null = null
  readonly inbox: BubbleInboxItem[] = []
  /** Waiters woken synchronously when `enqueueInbox` adds an item. */
  private readonly inboxWaiters = new Set<() => void>()
  controller: AbortController
  promise: Promise<void> | null = null
  brain: Brain | null = null
  /** Store observer for activity/token snapshots; never affects the run itself. */
  private lifecycleSink:
    ((kind: BubbleEventKind, detail?: Record<string, unknown>) => void) | null = null

  constructor(options: {
    id: string
    goal: string
    forkedContext?: WireMessage[]
    contextMode?: BubbleContextMode
    contextFiles?: string[]
    outputSchema?: Record<string, unknown> | null
    maxCycles?: number
    provider?: string
    model?: string
    thinking?: boolean
    thinkingEffort?: string | null
    timeoutSeconds?: number | null
    maxInputTokens?: number | null
    mode?: string
    parentId?: string | null
    rootId?: string
    depth?: number
    workspaceMode?: BubbleWorkspaceMode
    workspacePath?: string
    workspaceBranch?: string
    workspaceBase?: string
    workspaceRepo?: string
    createdAt?: Date
  }) {
    this.id = options.id
    this.goal = options.goal
    this.forked_context = [...(options.forkedContext ?? [])]
    this.context_mode = options.contextMode ?? 'full'
    this.context_files = normalizeBubbleContextFiles(options.contextFiles)
    this.output_schema = normalizeBubbleOutputSchema(options.outputSchema)
    this.forked_tree = []
    this.max_cycles = Math.max(1, Math.trunc(options.maxCycles ?? 10))
    this.initial_max_cycles = this.max_cycles
    this.provider = options.provider ?? ''
    this.model = options.model ?? ''
    this.thinking = options.thinking ?? true
    this.thinking_effort = options.thinkingEffort?.trim() || null
    this.timeout_seconds =
      typeof options.timeoutSeconds === 'number' &&
      Number.isFinite(options.timeoutSeconds) &&
      options.timeoutSeconds > 0
        ? options.timeoutSeconds
        : null
    this.max_input_tokens =
      typeof options.maxInputTokens === 'number' &&
      Number.isInteger(options.maxInputTokens) &&
      options.maxInputTokens > 0
        ? options.maxInputTokens
        : null
    this.mode = options.mode ?? ''
    this.parent_id = options.parentId?.trim() || null
    this.root_id = options.rootId?.trim() || this.id
    this.depth =
      typeof options.depth === 'number' && Number.isInteger(options.depth) && options.depth >= 1
        ? options.depth
        : 1
    this.workspace_mode = normalizeBubbleWorkspaceMode(options.workspaceMode)
    this.workspace_path = options.workspacePath ?? ''
    this.workspace_branch = options.workspaceBranch ?? ''
    this.workspace_base = options.workspaceBase ?? ''
    this.workspace_repo = options.workspaceRepo ?? ''
    this.created_at = options.createdAt ?? new Date()
    this.controller = new AbortController()
  }

  /**
   * A finished bubble, including one the process restart interrupted. An
   * interrupted bubble is inactive and waits for the main thread to resume or
   * ignore it, exactly like the other completed states. A `waiting` bubble is
   * deliberately not terminal: it stays in `store.active`, keeps participant
   * routing and `communicate` working, and only pauses cycle consumption.
   */
  isTerminal(): boolean {
    return (
      this.status === 'done' ||
      this.status === 'error' ||
      this.status === 'cancelled' ||
      this.status === 'timeout' ||
      this.status === 'interrupted' ||
      this.status === 'promoted'
    )
  }

  elapsedSeconds(now = new Date()): number {
    const end = this.finished_at ?? now
    return Math.max(0, (end.getTime() - this.created_at.getTime()) / 1000)
  }

  /** Binds the store that observes lifecycle changes for the admin event stream. */
  setLifecycleSink(
    sink: ((kind: BubbleEventKind, detail?: Record<string, unknown>) => void) | null,
  ): void {
    this.lifecycleSink = sink
  }

  private publishLifecycle(kind: BubbleEventKind, detail?: Record<string, unknown>): void {
    if (!this.lifecycleSink) return
    try {
      this.lifecycleSink(kind, detail)
    } catch {
      // An observer fault must never change how the bubble runs.
    }
  }

  /** Adds one provider call's usage to the bubble's lifetime totals. */
  recordTokenUsage(usage: Record<string, number> | null | undefined): void {
    if (!usage) return
    const input = usageCount(usage['input_tokens'])
    const output = usageCount(usage['output_tokens'])
    const cached = usageCount(usage['cached_tokens'])
    // Reasoning tokens are part of output tokens; never let the two contradict.
    const reasoning = Math.min(output, usageCount(usage['reasoning_tokens']))
    if (input === 0 && output === 0 && cached === 0 && reasoning === 0) return
    this.token_usage.input_tokens += input
    this.token_usage.output_tokens += output
    this.token_usage.cached_tokens += cached
    this.token_usage.reasoning_tokens += reasoning
    this.publishLifecycle('activity')
  }

  /**
   * Records what the bubble is doing right now and keeps the last non-idle
   * step for the merge message and the completed-bubble history. A real change
   * is published once; repeating `idle` does not flood the event stream.
   */
  setActivity(activity: BubbleActivity): void {
    const changed = this.activity !== activity
    this.activity = activity
    if (activity !== 'idle') {
      this.last_activity = activity
    }
    if (changed) this.publishLifecycle('activity')
  }

  /**
   * Adds one inbox item and wakes any `waitForInbox` waiter synchronously, so a
   * `waiting` bubble resumes without polling. Every producer must use this
   * method instead of pushing into `inbox` directly.
   */
  enqueueInbox(item: BubbleInboxItem): void {
    this.inbox.push(item)
    for (const wake of [...this.inboxWaiters]) {
      wake()
    }
  }

  /**
   * Resolves as soon as the inbox has an item, the timeout elapses, or the
   * signal aborts. An item already queued before the call resolves
   * immediately. The returned promise never rejects.
   */
  waitForInbox(
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<'message' | 'timeout' | 'aborted'> {
    if (this.inbox.length > 0) return Promise.resolve('message')
    if (signal?.aborted) return Promise.resolve('aborted')
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (outcome: 'message' | 'timeout' | 'aborted'): void => {
        if (settled) return
        settled = true
        this.inboxWaiters.delete(onMessage)
        signal?.removeEventListener('abort', onAbort)
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        resolve(outcome)
      }
      const onMessage = (): void => {
        if (this.inbox.length > 0) finish('message')
      }
      const onAbort = (): void => finish('aborted')
      this.inboxWaiters.add(onMessage)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => finish('timeout'), Math.max(1, Math.trunc(timeoutMs)))
        timer.unref?.()
      }
    })
  }
}

/**
 * Serializable view of one bubble, shared by the admin REST API and lifecycle
 * events. It carries identity, topology, live activity and lifetime usage.
 */
export function bubbleToDict(bubble: Bubble): Record<string, unknown> {
  return {
    id: bubble.id,
    goal: bubble.goal,
    status: bubble.status,
    promoted_sprite_id: bubble.promoted_sprite_id,
    mode: bubble.mode,
    provider: bubble.provider,
    model: bubble.model,
    thinking: bubble.thinking,
    thinking_effort: bubble.thinking_effort,
    timeout_seconds: bubble.timeout_seconds,
    max_input_tokens: bubble.max_input_tokens,
    stop_reason: bubble.stop_reason,
    cycles_used: bubble.cycles_used,
    max_cycles: bubble.max_cycles,
    participant_id: bubble.participant_id,
    conversation_id: bubble.conversation_id,
    handoff_transparency: bubble.handoff_transparency,
    resume_count: bubble.resume_count,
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
    palaces: bubble.palaces,
    created_at: bubble.created_at.toISOString(),
    finished_at: bubble.finished_at ? bubble.finished_at.toISOString() : null,
    elapsed_seconds: bubble.elapsedSeconds(),
    token_usage: { ...bubble.token_usage },
    activity: bubble.activity,
    last_activity: bubble.last_activity,
    result: bubble.result,
    error: bubble.error,
  }
}

export interface BubbleStoreOptions {
  maxConcurrent?: number
  timeoutResumeSeconds?: number
  /**
   * Directory for versioned bubble snapshots. Omitted, the store stays purely
   * in memory, which keeps unit tests from writing runtime state.
   */
  stateDir?: string | null
  /** Oldest finished snapshots pruned beyond this count. Defaults to 200. */
  maxPersistedSnapshots?: number
  /**
   * Runtime logs directory. When set, pruning or a start-up orphan sweep can
   * remove isolated bubble workspaces that live below `bubbles/worktrees` and
   * `bubbles/tmp` there.
   */
  logsDir?: string | null
  /** Workspace root a bubble inherits when no isolated workspace is requested. */
  workspaceRoot?: string | null
}

/**
 * Concurrency-bounded Bubble lifecycle registry with participant routing,
 * durable snapshots, restart recovery and resume across process boundaries.
 */
export class BubbleStore {
  /** In-memory-only history cap; a store with `stateDir` uses its disk budget. */
  private static readonly MAX_HISTORY = 20
  private static readonly DEFAULT_MAX_PERSISTED_SNAPSHOTS = 200

  private readonly active = new Map<string, Bubble>()
  private history: Bubble[] = []
  /** IDs issued by this process, so a trimmed history cannot free one for reuse. */
  private readonly issuedIds = new Set<string>()
  private _maxConcurrent: number
  private _timeoutResumeSeconds: number
  private readonly _stateDir: string | null
  private readonly _logsDir: string | null
  private readonly _workspaceRoot: string | null
  private readonly _maxPersistedSnapshots: number
  private _paused = false
  private readonly resumeWaiters = new Set<() => void>()
  private readonly lifecycleListeners = new Set<BubbleLifecycleListener>()
  /** Last terminal transition announced per bubble, to avoid duplicate events. */
  private readonly emittedTerminalEvents = new WeakMap<Bubble, string>()

  constructor(options: BubbleStoreOptions = {}) {
    this._maxConcurrent =
      typeof options.maxConcurrent === 'number' && options.maxConcurrent >= 1
        ? Math.trunc(options.maxConcurrent)
        : 10
    this._timeoutResumeSeconds =
      typeof options.timeoutResumeSeconds === 'number' &&
      Number.isFinite(options.timeoutResumeSeconds)
        ? Math.max(0, Math.trunc(options.timeoutResumeSeconds))
        : 300
    const stateDir = typeof options.stateDir === 'string' ? options.stateDir.trim() : ''
    this._stateDir = stateDir ? path.resolve(stateDir) : null
    const logsDir = typeof options.logsDir === 'string' ? options.logsDir.trim() : ''
    this._logsDir = logsDir ? path.resolve(logsDir) : null
    const workspaceRoot =
      typeof options.workspaceRoot === 'string' ? options.workspaceRoot.trim() : ''
    this._workspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : null
    this._maxPersistedSnapshots =
      typeof options.maxPersistedSnapshots === 'number' &&
      Number.isFinite(options.maxPersistedSnapshots)
        ? Math.max(1, Math.trunc(options.maxPersistedSnapshots))
        : BubbleStore.DEFAULT_MAX_PERSISTED_SNAPSHOTS
  }

  /** Snapshot directory, or `null` while the store is purely in memory. */
  get stateDir(): string | null {
    return this._stateDir
  }

  /** Logs directory used for isolated workspace cleanup, when configured. */
  get logsDir(): string | null {
    return this._logsDir
  }

  /** Workspace root a bubble inherits when no isolated workspace is requested. */
  get workspaceRoot(): string | null {
    return this._workspaceRoot
  }

  get maxPersistedSnapshots(): number {
    return this._maxPersistedSnapshots
  }

  get maxConcurrent(): number {
    return this._maxConcurrent
  }

  setMaxConcurrent(value: number): void {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      this._maxConcurrent = Math.trunc(value)
    }
  }

  get timeoutResumeSeconds(): number {
    return this._timeoutResumeSeconds
  }

  setTimeoutResumeSeconds(seconds: number): void {
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      this._timeoutResumeSeconds = Math.max(0, Math.trunc(seconds))
    }
  }

  /** Whether running bubbles are parked; see `setPaused`. */
  get paused(): boolean {
    return this._paused
  }

  /**
   * Parks every running bubble until `setPaused(false)`: each stops before its
   * next cycle or tool call, the way an admin pause stops the main loop. A
   * model request or tool call already in progress is left to finish.
   */
  setPaused(paused: boolean): void {
    this._paused = paused
    if (paused) return
    for (const resolve of [...this.resumeWaiters]) {
      this.resumeWaiters.delete(resolve)
      resolve()
    }
  }

  /**
   * Resolves once the store is not paused. A cancelled bubble must still clean
   * up, so an abort of `signal` ends the wait as well.
   */
  waitWhilePaused(signal?: AbortSignal): Promise<void> {
    if (!this._paused || signal?.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        this.resumeWaiters.delete(finish)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      this.resumeWaiters.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  activeCount(): number {
    return this.active.size
  }

  /** Number of observers currently attached, used to assert clean teardown. */
  get listenerCount(): number {
    return this.lifecycleListeners.size
  }

  /**
   * Follows every bubble lifecycle transition. The returned function
   * unsubscribes and is safe to call more than once.
   */
  subscribe(listener: BubbleLifecycleListener): () => void {
    this.lifecycleListeners.add(listener)
    return () => {
      this.lifecycleListeners.delete(listener)
    }
  }

  /**
   * Publishes one snapshot event to every observer. A failing observer is
   * isolated so it can never affect the bubble that emitted the transition.
   */
  emitEvent(kind: BubbleEventKind, bubble: Bubble, detail?: Record<string, unknown>): void {
    let event: BubbleLifecycleEvent
    try {
      event = {
        kind,
        ts: new Date().toISOString(),
        scope: bubble.mode ? 'subconscious' : 'bubbles',
        bubble: bubbleToDict(bubble),
        ...(detail ? { detail } : {}),
      }
    } catch (err) {
      log.warn(`Failed to build bubble event ${kind} for ${bubble.id}:`, err)
      return
    }
    for (const listener of [...this.lifecycleListeners]) {
      try {
        listener(event)
      } catch (err) {
        log.warn(`Bubble event listener failed for ${kind} on ${bubble.id}:`, err)
      }
    }
  }

  private bindLifecycle(bubble: Bubble): void {
    bubble.setLifecycleSink((kind, detail) => {
      // The dedicated `waiting` event already carries this transition, and a
      // terminal event already announced once must stay the last transition
      // even if cleanup resets the activity afterwards.
      if (kind === 'activity' && bubble.status === 'waiting') return
      const terminalKey = this.emittedTerminalEvents.get(bubble)
      if (kind === 'activity' && terminalKey === `${bubble.resume_count}:${bubble.status}`) {
        return
      }
      this.emitEvent(kind, bubble, detail)
    })
  }

  /** Announces a terminal status once per run; a resume starts a new run. */
  private emitTerminalEvent(bubble: Bubble): void {
    const kind = TERMINAL_EVENT_KINDS[bubble.status]
    if (!kind) return
    const key = `${bubble.resume_count}:${bubble.status}`
    if (this.emittedTerminalEvents.get(bubble) === key) return
    this.emittedTerminalEvents.set(bubble, key)
    this.emitEvent(kind, bubble)
  }

  create(options: {
    goal: string
    forkedContext: WireMessage[]
    contextMode?: BubbleContextMode
    contextFiles?: string[]
    outputSchema?: Record<string, unknown> | null
    maxCycles: number
    provider?: string
    model?: string
    thinking?: boolean
    thinkingEffort?: string | null
    timeoutSeconds?: number | null
    maxInputTokens?: number | null
    mode?: string
    /** Parent bubble when a bubble spawns a nested child; omitted on the main line. */
    parent?: Bubble | null
    /** Workspace mode chosen at spawn time; defaults to `shared`. */
    workspaceMode?: BubbleWorkspaceMode
  }): Bubble | string {
    if (this.active.size >= this._maxConcurrent) {
      return tr('tool_result.bubble.create_concurrency', {
        max: this._maxConcurrent,
        active: [...this.active.keys()].join(', '),
      })
    }
    const now = new Date()
    const baseId = formatBubbleTimestampId(now)
    let bubbleId = baseId
    let n = 2
    while (this.hasBubbleId(bubbleId)) {
      bubbleId = `${baseId}_${n}`
      n += 1
    }
    const bubble = new Bubble({
      id: bubbleId,
      goal: options.goal,
      forkedContext: options.forkedContext,
      contextMode: options.contextMode,
      contextFiles: options.contextFiles,
      outputSchema: options.outputSchema,
      maxCycles: options.maxCycles,
      provider: options.provider,
      model: options.model,
      thinking: options.thinking,
      thinkingEffort: options.thinkingEffort,
      timeoutSeconds: options.timeoutSeconds,
      maxInputTokens: options.maxInputTokens,
      mode: options.mode,
      parentId: options.parent?.id ?? null,
      rootId: options.parent?.root_id ?? bubbleId,
      depth: options.parent ? options.parent.depth + 1 : 1,
      workspaceMode: options.workspaceMode,
      createdAt: now,
    })
    this.issuedIds.add(bubbleId)
    this.active.set(bubbleId, bubble)
    this.bindLifecycle(bubble)
    this.saveSnapshot(bubble)
    this.emitEvent('spawned', bubble, { phase: 'created' })
    return bubble
  }

  private hasBubbleId(bubbleId: string): boolean {
    if (this.issuedIds.has(bubbleId)) return true
    if (this.active.has(bubbleId) || this.history.some((b) => b.id === bubbleId)) return true
    return this._stateDir !== null && existsSync(this.snapshotPath(bubbleId))
  }

  get(bubbleId: string): Bubble | undefined {
    const found = this.active.get(bubbleId) ?? this.history.find((b) => b.id === bubbleId)
    if (found) return found
    const hydrated = this.loadSnapshot(bubbleId)
    if (!hydrated) return undefined
    this.bindLifecycle(hydrated)
    this.history.push(hydrated)
    this.trimHistory()
    return hydrated
  }

  listActive(): Bubble[] {
    return [...this.active.values()]
  }

  listHistory(): Bubble[] {
    this.hydrateHistoryFromDisk()
    return [...this.history]
  }

  listAll(): Bubble[] {
    return [...this.active.values(), ...this.listHistory()]
  }

  /** Every known bubble spawned directly by `parentId`, active or finished. */
  listChildren(parentId: string): Bubble[] {
    return this.listAll().filter((bubble) => bubble.parent_id === parentId)
  }

  /**
   * Whether `bubbleId` is a strict descendant of `ancestorId` in the stored
   * parent chain. Missing bubbles, unknown links and cycles all return `false`.
   */
  isDescendantOf(bubbleId: string, ancestorId: string): boolean {
    if (!bubbleId || !ancestorId || bubbleId === ancestorId) return false
    let current = this.get(bubbleId)
    const seen = new Set<string>()
    while (current?.parent_id) {
      if (current.parent_id === ancestorId) return true
      if (seen.has(current.parent_id)) return false
      seen.add(current.parent_id)
      current = this.get(current.parent_id)
    }
    return false
  }

  private snapshotPath(bubbleId: string): string {
    return path.join(this._stateDir ?? '', `${bubbleId}.state.json`)
  }

  private listSnapshotFiles(): string[] {
    if (!this._stateDir) return []
    try {
      return readdirSync(this._stateDir)
        .filter((name) => name.endsWith('.state.json'))
        .sort()
        .map((name) => path.join(this._stateDir!, name))
    } catch {
      return []
    }
  }

  private loadSnapshot(bubbleId: string): Bubble | null {
    if (!this._stateDir) return null
    return this.loadSnapshotFile(this.snapshotPath(bubbleId))
  }

  private loadSnapshotFile(filePath: string): Bubble | null {
    const raw = readJsonFileSync<unknown>(filePath)
    if (!raw) return null
    const bubble = bubbleFromSnapshotRecord(raw)
    // Subconscious snapshots are never written, but an older or hand-made file
    // must not leak into the main thread's history.
    return bubble && !bubble.mode ? bubble : null
  }

  /** Loads snapshots absent from memory so `/bubbles` and `listHistory` see them. */
  private hydrateHistoryFromDisk(): void {
    if (!this._stateDir) return
    let changed = false
    for (const file of this.listSnapshotFiles()) {
      const bubble = this.loadSnapshotFile(file)
      if (!bubble) continue
      if (this.active.has(bubble.id) || this.history.some((b) => b.id === bubble.id)) continue
      this.bindLifecycle(bubble)
      this.history.push(bubble)
      changed = true
    }
    if (changed) this.trimHistory()
  }

  /**
   * Writes one versioned snapshot atomically. Subconscious bubbles and stores
   * without a `stateDir` are a no-op; a write failure is logged, never thrown
   * into the bubble loop.
   */
  saveSnapshot(bubble: Bubble): void {
    if (!this._stateDir) return
    if (bubble.mode) {
      // A silent subconscious bubble must not leave a resumable snapshot or a
      // restart notice behind, even if its mode was assigned after creation.
      try {
        rmSync(this.snapshotPath(bubble.id), { force: true })
      } catch {
        // ignore cleanup failure
      }
      return
    }
    try {
      atomicWriteJsonSync(this.snapshotPath(bubble.id), bubbleToSnapshotRecord(bubble))
    } catch (err) {
      log.warn(`Failed to persist bubble snapshot for ${bubble.id}:`, err)
      return
    }
    this.prunePersistedSnapshots()
  }

  private prunePersistedSnapshots(): void {
    const files = this.listSnapshotFiles()
    if (files.length <= this._maxPersistedSnapshots) return
    const finished: Array<{
      file: string
      createdAt: string
      finishedAt: string
      raw: Record<string, unknown>
    }> = []
    for (const file of files) {
      const raw = readJsonFileSync<unknown>(file)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const rec = raw as Record<string, unknown>
      if (rec['version'] !== BUBBLE_SNAPSHOT_VERSION) continue
      // Running and waiting snapshots are live state; only start-up recovery
      // may turn them into `interrupted`, so pruning must not remove them. A
      // promoted snapshot anchors the sprite's inherited workspace.
      if (rec['status'] === 'running' || rec['status'] === 'waiting') continue
      if (rec['status'] === 'promoted') continue
      finished.push({
        file,
        createdAt: snapshotString(rec['created_at']),
        finishedAt: snapshotString(rec['finished_at']),
        raw: rec,
      })
    }
    finished.sort((a, b) => {
      const left = a.finishedAt || a.createdAt
      const right = b.finishedAt || b.createdAt
      return (
        left.localeCompare(right) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.file.localeCompare(b.file)
      )
    })
    const excess = files.length - this._maxPersistedSnapshots
    for (let i = 0; i < Math.min(excess, finished.length); i += 1) {
      const record = finished[i]!
      try {
        rmSync(record.file, { force: true })
        this.cleanupWorkspaceForSnapshotRecord(record.raw)
      } catch (err) {
        log.warn(`Failed to prune bubble snapshot ${record.file}:`, err)
      }
    }
  }

  /**
   * Releases the isolated workspace of a pruned snapshot. Without a configured
   * `logsDir` the workspace is left for a later start-up sweep, so this can
   * never delete a path outside the runtime tree.
   */
  private cleanupWorkspaceForSnapshotRecord(rec: Record<string, unknown>): void {
    if (!this._logsDir) return
    // The sprite owns the promoted bubble's workspace now.
    if (rec['status'] === 'promoted') return
    const bubbleId = snapshotString(rec['id']).trim()
    const mode = normalizeBubbleWorkspaceMode(rec['workspace_mode'])
    if (!bubbleId || mode === 'shared') return
    cleanupBubbleWorkspace({
      bubbleId,
      mode,
      path: snapshotString(rec['workspace_path']),
      branch: snapshotString(rec['workspace_branch']),
      base: snapshotString(rec['workspace_base']),
      repo: snapshotString(rec['workspace_repo']),
      logsDir: this._logsDir,
    })
  }

  /**
   * Removes isolated workspaces whose bubble snapshot no longer exists, such
   * as one left by a crash between worktree creation and the first snapshot
   * write. Runs at start-up when the store knows its logs directory.
   */
  cleanupOrphanedWorkspaces(): number {
    if (!this._logsDir) return 0
    const known = new Set<string>([
      ...this.active.keys(),
      ...this.history.map((bubble) => bubble.id),
      ...this.issuedIds,
    ])
    for (const file of this.listSnapshotFiles()) {
      const raw = readJsonFileSync<unknown>(file)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const id = snapshotString((raw as Record<string, unknown>)['id']).trim()
      if (id) known.add(id)
    }
    return cleanupOrphanedBubbleWorkspaces({ logsDir: this._logsDir, knownBubbleIds: known })
  }

  /**
   * Marks snapshots left `running` or waiting for input by a previous process
   * as `interrupted`, removes dangling `assistant[tool_calls]` chains, writes
   * them back and adds them to history. Returns the interrupted bubbles for the
   * start-up notice.
   */
  recoverInterruptedOnStartup(now = new Date()): Bubble[] {
    if (!this._stateDir) return []
    const recovered: Bubble[] = []
    for (const file of this.listSnapshotFiles()) {
      const bubble = this.loadSnapshotFile(file)
      if (!bubble || (bubble.status !== 'running' && bubble.status !== 'waiting')) continue
      bubble.status = 'interrupted'
      bubble.setActivity('idle')
      if (!bubble.finished_at) bubble.finished_at = now
      if (bubble.compressed_context) {
        bubble.compressed_context = cleanupIncompleteToolCalls(bubble.compressed_context).messages
      }
      bubble.inner_messages = cleanupIncompleteToolCalls(bubble.inner_messages).messages
      this.bindLifecycle(bubble)
      this.saveSnapshot(bubble)
      this.emitTerminalEvent(bubble)
      if (!this.active.has(bubble.id)) {
        // Replace a copy a prior `get()` hydrated while the snapshot was still
        // `running`, so later lookups observe the interrupted state.
        const existing = this.history.findIndex((b) => b.id === bubble.id)
        if (existing >= 0) this.history[existing] = bubble
        else this.history.push(bubble)
      }
      recovered.push(bubble)
    }
    this.trimHistory()
    // Interrupted snapshots stay resumable; only workspaces with no snapshot
    // at all are orphans and safe to remove here.
    this.cleanupOrphanedWorkspaces()
    return recovered
  }

  private trimHistory(): void {
    const limit = this._stateDir ? this._maxPersistedSnapshots : BubbleStore.MAX_HISTORY
    if (this.history.length > limit) {
      this.history = this.history.slice(-limit)
    }
  }

  /**
   * Return the unambiguous active bubble bound to an inbound message.
   * Mirrors Python `BubbleStore.find_active_for_message`.
   */
  findActiveForMessage(participantId: string, conversationId?: string | null): Bubble | null {
    const candidates = [...this.active.values()].filter(
      (b) => !b.isTerminal() && b.participant_id === participantId,
    )
    if (candidates.length === 0) return null

    if (conversationId) {
      const exact = candidates.filter((b) => b.conversation_id === conversationId)
      if (exact.length === 1) return exact[0]!
      if (exact.length > 1) return null
    }

    const participantOnly = candidates.filter((b) => !b.conversation_id)
    return participantOnly.length === 1 ? participantOnly[0]! : null
  }

  markDone(bubble: Bubble): void {
    if (!bubble.finished_at) {
      bubble.finished_at = new Date()
    }
    this.active.delete(bubble.id)
    this.history = this.history.filter((b) => b.id !== bubble.id)
    this.history.push(bubble)
    this.trimHistory()
    this.saveSnapshot(bubble)
    this.emitTerminalEvent(bubble)
  }

  /**
   * Ends a bubble because it became a sprite. A running or waiting bubble is
   * stopped cooperatively: its isolated workspace is preserved, its background
   * descendants are cancelled, and the final `promoted` snapshot is written
   * before this resolves. Promoting an already finished bubble just records the
   * link. `bubble_promote` validates which statuses may reach this method.
   */
  async promote(
    bubbleId: string,
    spriteId: string,
    options: { waitMs?: number } = {},
  ): Promise<Bubble | string> {
    const bubble = this.get(bubbleId)
    if (!bubble) return tr('tool_result.bubble.missing', { id: bubbleId })
    const promotedSpriteId = spriteId.trim()
    if (!promotedSpriteId) return tr('tool_result.sprite.sprite_id_required')
    if (bubble.mode) return tr('tool_result.sprite.promotion_subconscious')

    const wasActive = this.active.has(bubble.id)
    if (wasActive) {
      for (const candidate of [...this.active.values()]) {
        if (
          candidate.id !== bubble.id &&
          !candidate.isTerminal() &&
          this.isDescendantOf(candidate.id, bubble.id)
        ) {
          this.cancelOne(candidate)
        }
      }
    }
    bubble.preserve_workspace = true
    bubble.suppress_auto_merge = true
    bubble.promoted_sprite_id = promotedSpriteId
    bubble.status = 'promoted'
    if (!bubble.finished_at) bubble.finished_at = new Date()
    bubble.setActivity('idle')
    this.active.delete(bubble.id)
    this.history = this.history.filter((b) => b.id !== bubble.id)
    this.history.push(bubble)
    this.trimHistory()
    this.saveSnapshot(bubble)
    this.emitTerminalEvent(bubble)
    if (wasActive) {
      bubble.controller.abort(new Error('bubble promoted to sprite'))
      const waitMs =
        typeof options.waitMs === 'number' && Number.isFinite(options.waitMs)
          ? Math.max(0, Math.trunc(options.waitMs))
          : 5_000
      if (bubble.promise && waitMs > 0) {
        await Promise.race([
          bubble.promise.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, waitMs)
            timer.unref?.()
          }),
        ])
      }
    }
    return bubble
  }

  /**
   * Resumes any finished bubble (`done`, `timeout`, `error`, `interrupted`)
   * with extra cycles. `running` and `cancelled` bubbles stay rejected, and a
   * snapshotted bubble is looked up from disk, so a resume survives restarts.
   * `timeoutResumeSeconds <= 0` keeps its documented meaning as the switch
   * that disables timed-out resumption; the other finished states remain
   * manually resumable.
   */
  resume(
    bubbleId: string,
    options: { additionalCycles: number; maxCyclesCap: number },
  ): Bubble | string {
    const bubble = this.get(bubbleId)
    if (!bubble) {
      return tr('tool_result.bubble.missing', { id: bubbleId })
    }
    if (bubble.status === 'promoted') {
      return tr('tool_result.bubble.resume_promoted', {
        id: bubbleId,
        sprite: `sprite:${bubble.promoted_sprite_id}`,
      })
    }
    if (
      bubble.status !== 'done' &&
      bubble.status !== 'timeout' &&
      bubble.status !== 'error' &&
      bubble.status !== 'interrupted'
    ) {
      return tr('tool_result.bubble.resume_wrong_status', {
        id: bubbleId,
        status: bubble.status,
      })
    }
    if (this.active.has(bubble.id)) {
      return tr('tool_result.bubble.resume_ending_cleanup', { id: bubbleId })
    }
    if (bubble.status === 'timeout' && this._timeoutResumeSeconds <= 0) {
      return tr('tool_result.bubble.resume_disabled')
    }
    if (this.active.size >= this._maxConcurrent) {
      return tr('tool_result.bubble.resume_concurrency', {
        max: this._maxConcurrent,
        active: [...this.active.keys()].join(', '),
      })
    }
    const requested = Math.max(1, Math.trunc(options.additionalCycles))
    const nextMaxCycles = Math.min(
      options.maxCyclesCap,
      Math.max(bubble.max_cycles, bubble.cycles_used) + requested,
    )
    if (nextMaxCycles <= bubble.cycles_used) {
      return tr('tool_result.bubble.resume_cycle_cap', {
        id: bubbleId,
        cap: options.maxCyclesCap,
      })
    }

    const now = new Date()
    this.history = this.history.filter((b) => b !== bubble)
    this.active.set(bubble.id, bubble)
    bubble.previous_status = bubble.status
    bubble.status = 'running'
    bubble.error = ''
    bubble.stop_reason = ''
    bubble.finished_at = null
    bubble.max_cycles = nextMaxCycles
    bubble.resume_count += 1
    bubble.last_resumed_at = now
    bubble.controller = new AbortController()
    this.bindLifecycle(bubble)
    this.saveSnapshot(bubble)
    this.emitEvent('resumed', bubble, {
      previous_status: bubble.previous_status,
    })
    return bubble
  }

  /**
   * Cancels one active bubble and, recursively, every active descendant. A
   * cancelled parent must never leave its background children running.
   */
  cancel(bubbleId: string): boolean {
    const bubble = this.active.get(bubbleId)
    if (!bubble || bubble.isTerminal()) return false
    this.cancelOne(bubble)
    for (const candidate of [...this.active.values()]) {
      if (
        candidate.id !== bubble.id &&
        !candidate.isTerminal() &&
        this.isDescendantOf(candidate.id, bubble.id)
      ) {
        this.cancelOne(candidate)
      }
    }
    return true
  }

  private cancelOne(bubble: Bubble): void {
    if (bubble.isTerminal()) return
    bubble.status = 'cancelled'
    bubble.error = tr('bubble.cancelled')
    bubble.finished_at = new Date()
    this.saveSnapshot(bubble)
    this.emitTerminalEvent(bubble)
    bubble.controller.abort(new Error('bubble cancelled'))
  }

  cancelAll(): void {
    for (const id of [...this.active.keys()]) {
      this.cancel(id)
    }
  }
}

const INTERNAL_ROUTER_SOURCES = new Set([
  'alarm',
  'attention',
  'attention_digest',
  'attention_feedback',
  'bubble',
  'room',
  // A sprite reporting to the main line must never be swallowed by a bubble
  // that happens to be bound to a `sprite:<id>` address.
  'sprite',
  'code_job',
  'compress_memory',
  'system',
  'task_reminder',
  'web_async',
])

/**
 * InboxWatcher interceptor routing participant-bound inbound events directly
 * to an unambiguous active bubble, matching `src/coworker/agent/bubble_router.py`.
 */
export function createBubbleMessageRouter(store: BubbleStore): InboundInterceptor {
  return (event: IncomingEvent): boolean => {
    if (INTERNAL_ROUTER_SOURCES.has(event.source) || !event.participant_id) {
      return false
    }
    const bubble = store.findActiveForMessage(event.participant_id, event.conversation_id)
    if (!bubble) return false
    bubble.enqueueInbox({ kind: 'inbound_event', event })
    log.info(
      `Routed inbound message from ${event.participant_id}` +
        `${event.conversation_id ? `/${event.conversation_id}` : ''} directly to bubble ${bubble.id}`,
    )
    return true
  }
}
