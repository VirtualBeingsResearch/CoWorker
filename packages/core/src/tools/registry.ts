import type { ContentBlock } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { localizeToolDefinition } from './schema.js'

const log = getLogger('core.tools.registry')

/**
 * Thrown by `restart_self` to abort the current tool loop cleanly before a premature
 * tool result is appended, preserving the dangling `assistant[tool_calls]` tail until
 * the fresh worker process injects the real post-restart result on startup.
 */
export class RestartRequestedError extends Error {
  constructor(message = 'Process restart requested') {
    super(message)
    this.name = 'RestartRequestedError'
  }
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolExecutionResult {
  tool_call_id: string
  content: string
  content_blocks?: ContentBlock[]
  is_error: boolean
  /** Memories a tool brought into the conversation, so they are not recalled again. */
  recalled_memory_ids?: string[]
}

export interface ToolContext {
  signal?: AbortSignal
  /**
   * The thread the call runs for: a bubble's id inside that bubble, absent in
   * the main loop. Tools that report through the inbox or hold live handles use
   * it to keep threads apart; a bubble has no inbox, so such a tool answers
   * inline instead.
   */
  owner?: string
  /**
   * Whether the caller needs the real result inline instead of a background
   * handoff. Deliberately separate from `owner`, which browser sessions use for
   * their ownership checks: a script run on the main line keeps `owner`
   * undefined while still waiting for web results.
   */
  inline?: boolean
  /** The outer tool call this context belongs to, set by `ToolRegistry.invoke`. */
  toolCallId?: string
}

/** Structured output of a tool; a string is the shorthand for `{ content }`. */
export interface ToolOutputObject {
  content: string
  content_blocks?: ContentBlock[]
  /**
   * `true` returns the content as an error result, for example the partial
   * output of a timed-out job, instead of throwing it away.
   */
  is_error?: boolean
  /** Memories the tool surfaced or stored; the loop records them on the tool message. */
  recalled_memory_ids?: string[]
}

/** What a tool returns. */
export type ToolExecuteOutput = string | ToolOutputObject

/** One call of the batch the agent loop is about to execute. */
export interface BatchToolCall {
  name: string
  arguments?: Record<string, unknown>
}

export interface Tool {
  readonly definition: ToolDefinition
  readonly visionModelOnly?: boolean
  readonly textModelOnly?: boolean
  /**
   * Marks a purely read-only tool with no shared write side effects. A bubble
   * may run contiguous safe calls from one batch concurrently; results are
   * still logged and appended in the original call order.
   */
  readonly concurrencySafe?: boolean
  execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolExecuteOutput>
  /**
   * Told which calls the agent loop will execute in the current batch, before
   * any of them runs (Python `Tool.prepare_batch`). A tool that hands several
   * calls to one waiter flushes only after the last one because of it.
   */
  prepareBatch?(calls: ReadonlyArray<BatchToolCall>): void
}

/**
 * Raised when one or more tools cannot be registered. Every issue found in the
 * batch is reported and nothing is committed (mirrors Python's `RegistrationError`).
 * The text is developer-facing wiring diagnostics, not model-visible output.
 */
export class ToolRegistrationError extends Error {
  readonly subject: string
  readonly issues: readonly string[]

  constructor(subject: string, issues: readonly string[]) {
    const list = [...issues]
    super(
      `${subject} registration failed with ${list.length} ${
        list.length === 1 ? 'issue' : 'issues'
      }:\n${list.map((issue) => `  - ${issue}`).join('\n')}`,
    )
    this.name = 'ToolRegistrationError'
    this.subject = subject
    this.issues = list
  }
}

function isToolLike(value: unknown): value is Tool {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Tool>
  return (
    typeof candidate.definition === 'object' &&
    candidate.definition !== null &&
    typeof candidate.execute === 'function'
  )
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  private readonly intercepts = new Map<string, string>()
  /**
   * Whether `definitions()` leaves intercepted tools out. Off by default:
   * intercepted tools normally stay visible so a scoped view can stay
   * byte-identical to the registry it was derived from and a fork keeps the
   * parent's prompt prefix cache.
   */
  private hideIntercepted = false

  constructor(intercepts?: Record<string, string>) {
    if (intercepts) {
      for (const [name, reason] of Object.entries(intercepts)) {
        this.intercepts.set(name, reason)
      }
    }
  }

  register(tool: Tool): void {
    this.commit(this.validatedEntries([tool], 'tool'))
  }

  /** Registers several tools atomically: a problem in any of them registers none. */
  registerMany(tools: Iterable<Tool>): void {
    this.commit(this.validatedEntries([...tools], 'tool batch'))
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  /** The names of the tools in this view, in registration order. */
  names(): string[] {
    return [...this.tools.keys()]
  }

  /** Whether this view refuses to execute `name` at runtime. */
  isIntercepted(name: string): boolean {
    return this.intercepts.has(name)
  }

  /**
   * Offers the batch to every tool in it that defines `prepareBatch`, once per
   * tool and before any call runs (Python `ToolRegistry.prepare_batch`). An
   * intercepted tool never executes, so it is not told about a batch it cannot
   * run: a client tool would otherwise announce calls that are refused later.
   */
  prepareBatch(calls: ReadonlyArray<BatchToolCall>): void {
    const visited = new Set<string>()
    for (const call of calls) {
      if (visited.has(call.name)) continue
      visited.add(call.name)
      if (this.intercepts.has(call.name)) continue
      this.tools.get(call.name)?.prepareBatch?.(calls)
    }
  }

  /**
   * Schemas offered to the model, with descriptions localized from the
   * `tool_schema` catalog of the active locale.
   *
   * Intercepts do not hide tools by default: like Python's
   * `registry.get_schemas`, an intercepted tool stays visible and only its
   * execution is blocked (with the intercept reason returned to the model).
   * A view built with `scoped({ hideIntercepted: true })` leaves them out
   * instead, which is only safe when the view has no prompt prefix to reuse.
   */
  definitions(options?: { modelHasVision?: boolean }): ToolDefinition[] {
    const modelHasVision = options?.modelHasVision ?? true
    return [...this.tools.values()]
      .filter((t) => {
        if (t.textModelOnly && modelHasVision) return false
        if (t.visionModelOnly && !modelHasVision) return false
        if (this.hideIntercepted && this.intercepts.has(t.definition.name)) return false
        return true
      })
      .map((t) => localizeToolDefinition(t.definition))
  }

  /**
   * Returns a scoped view sharing this registry's tool instances. Same-named
   * `replacements` take the place of the inherited tools (extra replacements are
   * added). The view inherits this registry's intercepts; `options.intercepts` are
   * merged on top. `hideIntercepted` removes intercepted tools from the view's
   * `definitions()`; it is meant for a context with no prompt cache to reuse.
   */
  scoped(
    options: {
      replacements?: Tool[]
      intercepts?: Record<string, string>
      hideIntercepted?: boolean
    } = {},
  ): ToolRegistry {
    const view = new ToolRegistry(Object.fromEntries(this.intercepts))
    view.hideIntercepted = options.hideIntercepted ?? this.hideIntercepted
    for (const tool of this.tools.values()) {
      view.tools.set(tool.definition.name, tool)
    }
    for (const [name, reason] of Object.entries(options.intercepts ?? {})) {
      view.intercepts.set(name, reason)
    }
    for (const [name, tool] of this.validatedEntries(
      options.replacements ?? [],
      'tool replacements',
      // Replacing an inherited tool of the same name is the point of `scoped()`.
      true,
    )) {
      view.tools.set(name, tool)
    }
    return view
  }

  async invoke(
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    context: ToolContext = {},
  ): Promise<ToolExecutionResult> {
    const interceptReason = this.intercepts.get(name)
    if (interceptReason !== undefined) {
      return {
        tool_call_id: toolCallId,
        content: interceptReason,
        is_error: true,
      }
    }
    const tool = this.tools.get(name)
    if (!tool) {
      return {
        tool_call_id: toolCallId,
        content: tr('tools.framework.unknown', { name }),
        is_error: true,
      }
    }
    const effectiveContext: ToolContext =
      context.toolCallId !== undefined ? context : { ...context, toolCallId }
    try {
      const output = await tool.execute(args, effectiveContext)
      if (typeof output === 'string') {
        return { tool_call_id: toolCallId, content: output, is_error: false }
      }
      return {
        tool_call_id: toolCallId,
        content: output.content,
        ...(output.content_blocks ? { content_blocks: output.content_blocks } : {}),
        is_error: output.is_error === true,
        ...(output.recalled_memory_ids && output.recalled_memory_ids.length > 0
          ? { recalled_memory_ids: output.recalled_memory_ids }
          : {}),
      }
    } catch (err) {
      if (err instanceof RestartRequestedError) {
        throw err
      }
      // Tools also throw to hand the model an error result, as Python's did by
      // returning one, so this is a handled failure rather than always a crash.
      log.warn(`Tool '${name}' raised:`, err)
      return {
        tool_call_id: toolCallId,
        content: tr('tools.framework.execution_error', {
          error: err instanceof Error ? err.message : String(err),
        }),
        is_error: true,
      }
    }
  }

  /**
   * Validates a batch of tools and returns `(name, tool)` pairs without touching
   * the registry: names must be non-empty strings without surrounding whitespace
   * and must be unique within the batch. Unless `allowExisting` is set, a name
   * that is already registered is reported as well.
   */
  private validatedEntries(
    tools: Tool[],
    subject: string,
    allowExisting = false,
  ): Array<[string, Tool]> {
    const issues: string[] = []
    const entries: Array<[string, Tool]> = []
    const pendingNames = new Map<string, number>()
    tools.forEach((tool, idx) => {
      const index = idx + 1
      const label = `item ${index}`
      if (!isToolLike(tool)) {
        issues.push(`${label} must be a Tool with a definition and an execute() function`)
        return
      }
      const name = tool.definition.name
      if (typeof name !== 'string') {
        issues.push(`${label} name must be a string`)
        return
      }
      if (!name.trim()) {
        issues.push(`${label} name is required`)
        return
      }
      if (name !== name.trim()) {
        issues.push(`${label} name must not have surrounding whitespace`)
        return
      }
      if (!allowExisting && this.tools.has(name)) {
        issues.push(`${label} name '${name}' is already registered`)
      }
      const firstIndex = pendingNames.get(name)
      if (firstIndex !== undefined) {
        issues.push(`${label} name '${name}' duplicates item ${firstIndex}`)
      } else {
        pendingNames.set(name, index)
      }
      entries.push([name, tool])
    })
    if (issues.length > 0) {
      throw new ToolRegistrationError(subject, issues)
    }
    return entries
  }

  private commit(entries: Array<[string, Tool]>): void {
    for (const [name, tool] of entries) {
      this.tools.set(name, tool)
      log.debug(`Registered tool: ${name}`)
    }
  }
}
