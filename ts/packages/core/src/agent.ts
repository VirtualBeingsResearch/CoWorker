import type { MemoryEngine } from '@coworker/memory'
import type { Brain } from './brain.js'
import { ShortTermMemory } from './shortTerm.js'
import type { SystemPromptBuilder } from './systemPrompt.js'
import { ToolRegistry } from './tools/registry.js'

export interface AgentState {
  is_running: boolean
  is_sleeping: boolean
  current_provider: string
  current_model: string
  cycle_count: number
  setup_mode: boolean
}

export interface QueuedInboundMessage {
  sender_id: string
  content: string
  conversation_id: string | null
  source: 'rest' | 'desktop' | 'system'
  received_at: string
  raw?: Record<string, unknown>
}

export interface AgentRuntimeOptions {
  brain: Brain
  memory: MemoryEngine
  tools?: ToolRegistry
  systemPromptBuilder?: SystemPromptBuilder
  shortTermDbPath?: string
  identityName?: string
  setupMode?: boolean
  maxToolRounds?: number
}

export class AgentRuntime {
  readonly brain: Brain
  readonly memory: MemoryEngine
  readonly tools: ToolRegistry
  readonly systemPromptBuilder: SystemPromptBuilder | null
  readonly shortTerm: ShortTermMemory
  readonly inbox: QueuedInboundMessage[] = []
  readonly identity: { name: string }
  readonly state: AgentState
  private readonly maxToolRounds: number

  constructor(options: AgentRuntimeOptions) {
    this.brain = options.brain
    this.memory = options.memory
    this.tools = options.tools ?? new ToolRegistry()
    this.systemPromptBuilder = options.systemPromptBuilder ?? null
    this.shortTerm = new ShortTermMemory(options.shortTermDbPath)
    this.identity = { name: options.identityName ?? '' }
    this.maxToolRounds = options.maxToolRounds ?? 8
    this.state = {
      is_running: true,
      is_sleeping: false,
      current_provider: options.brain.currentProvider,
      current_model: options.brain.currentModel,
      cycle_count: 0,
      setup_mode: options.setupMode ?? false,
    }
  }

  enqueue(msg: Omit<QueuedInboundMessage, 'received_at'>): QueuedInboundMessage {
    const entry: QueuedInboundMessage = {
      ...msg,
      received_at: new Date().toISOString(),
    }
    this.inbox.push(entry)
    return entry
  }

  /**
   * Executes one inbound turn, including multi-round tool calls until the
   * model finishes (`end_turn`) or `maxToolRounds` is reached.
   */
  async stepOnce(signal?: AbortSignal): Promise<string | null> {
    const next = this.inbox.shift()
    if (!next) return null
    const hasCommunicateTool = this.tools.definitions().some((d) => d.name === 'communicate')
    const formattedContent =
      hasCommunicateTool && next.sender_id && next.source !== 'system'
        ? `[来自 ${next.sender_id}${next.conversation_id ? ` | conversation_id=${next.conversation_id}` : ''}]\n${next.content}`
        : next.content
    this.shortTerm.append({
      role: 'user',
      content: formattedContent,
      source: next.source,
    })

    const recalled = await this.memory.search({ query: next.content, top_k: 5 }, signal)
    const basePrompt = this.systemPromptBuilder?.build() ?? ''
    const recalledBlock =
      recalled.length > 0
        ? `Relevant memories:\n${recalled.map((m) => `- ${m.content}`).join('\n')}`
        : ''
    const context = [basePrompt, recalledBlock].filter(Boolean).join('\n\n')

    let finalContent = ''
    const toolDefs = this.tools.definitions()
    for (let round = 0; round < this.maxToolRounds; round += 1) {
      const response = await this.brain.think(
        [...this.shortTerm.all()],
        context,
        signal,
        toolDefs.length > 0 ? toolDefs : undefined,
      )
      this.state.current_provider = response.provider
      this.state.current_model = response.model
      finalContent = response.content

      this.shortTerm.append({
        role: 'assistant',
        content: response.content,
        usage: response.usage,
        recalled_memory_ids: round === 0 ? recalled.map((m) => m.id) : [],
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

      if (response.toolCalls.length === 0 || response.stopReason !== 'tool_use') {
        break
      }

      for (const tc of response.toolCalls) {
        const result = await this.tools.invoke(tc.id, tc.name, tc.arguments, { signal })
        this.shortTerm.append({
          role: 'tool',
          tool_call_id: result.tool_call_id,
          content: result.content,
        })
      }
    }

    this.state.cycle_count += 1
    return finalContent
  }

  close(): void {
    this.shortTerm.close()
  }
}
