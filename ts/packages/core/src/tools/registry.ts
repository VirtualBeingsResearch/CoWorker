export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolExecutionResult {
  tool_call_id: string
  content: string
  is_error: boolean
}

export interface ToolContext {
  signal?: AbortSignal
}

export interface Tool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>, context: ToolContext): Promise<string>
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()

  register(tool: Tool): void {
    this.tools.set(tool.definition.name, tool)
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => t.definition)
  }

  async invoke(
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    context: ToolContext = {},
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      return {
        tool_call_id: toolCallId,
        content: `Unknown tool: ${name}`,
        is_error: true,
      }
    }
    try {
      const content = await tool.execute(args, context)
      return { tool_call_id: toolCallId, content, is_error: false }
    } catch (err) {
      return {
        tool_call_id: toolCallId,
        content: err instanceof Error ? err.message : String(err),
        is_error: true,
      }
    }
  }
}
