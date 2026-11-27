import type { ContentBlock } from '@coworker/contracts'
import { localizeToolDefinition } from './schema.js'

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
}

export interface ToolContext {
  signal?: AbortSignal
}

/**
 * What a tool returns. A string is always a success; an object may flag
 * `is_error: true` to return content (for example the partial output of a timed-out
 * job) as an error result without throwing it away.
 */
export type ToolExecuteOutput =
  string | { content: string; content_blocks?: ContentBlock[]; is_error?: boolean }

export interface Tool {
  readonly definition: ToolDefinition
  readonly visionModelOnly?: boolean
  readonly textModelOnly?: boolean
  execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolExecuteOutput>
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  private readonly intercepts = new Map<string, string>()

  constructor(intercepts?: Record<string, string>) {
    if (intercepts) {
      for (const [name, reason] of Object.entries(intercepts)) {
        this.intercepts.set(name, reason)
      }
    }
  }

  register(tool: Tool): void {
    this.tools.set(tool.definition.name, tool)
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  definitions(options?: { modelHasVision?: boolean }): ToolDefinition[] {
    const modelHasVision = options?.modelHasVision ?? true
    return [...this.tools.values()]
      .filter((t) => {
        if (this.intercepts.has(t.definition.name)) return false
        if (t.textModelOnly && modelHasVision) return false
        if (t.visionModelOnly && !modelHasVision) return false
        return true
      })
      .map((t) => localizeToolDefinition(t.definition))
  }

  scoped(
    options: { replacements?: Tool[]; intercepts?: Record<string, string> } = {},
  ): ToolRegistry {
    const view = new ToolRegistry(options.intercepts)
    for (const tool of this.tools.values()) {
      view.register(tool)
    }
    for (const replacement of options.replacements ?? []) {
      view.register(replacement)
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
        content: `Unknown tool: ${name}`,
        is_error: true,
      }
    }
    try {
      const output = await tool.execute(args, context)
      if (typeof output === 'string') {
        return { tool_call_id: toolCallId, content: output, is_error: false }
      }
      return {
        tool_call_id: toolCallId,
        content: output.content,
        ...(output.content_blocks ? { content_blocks: output.content_blocks } : {}),
        is_error: output.is_error === true,
      }
    } catch (err) {
      if (err instanceof RestartRequestedError) {
        throw err
      }
      return {
        tool_call_id: toolCallId,
        content: err instanceof Error ? err.message : String(err),
        is_error: true,
      }
    }
  }
}
