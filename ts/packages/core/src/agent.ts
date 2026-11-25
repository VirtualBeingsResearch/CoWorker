import type { WireMessage } from '@coworker/contracts'
import type { MemoryEngine } from '@coworker/memory'
import type { Brain } from './brain.js'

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

export class ShortTermMemory {
  private readonly messages: WireMessage[] = []
  private earliestTs: string | null = null

  append(message: WireMessage): void {
    const ts = message.timestamp ?? new Date().toISOString()
    if (!this.earliestTs) this.earliestTs = ts
    this.messages.push({ ...message, timestamp: ts })
  }

  all(): readonly WireMessage[] {
    return this.messages
  }

  get earliestTimestamp(): string | null {
    return this.earliestTs
  }
}

export interface AgentRuntimeOptions {
  brain: Brain
  memory: MemoryEngine
  identityName?: string
  setupMode?: boolean
}

export class AgentRuntime {
  readonly brain: Brain
  readonly memory: MemoryEngine
  readonly shortTerm = new ShortTermMemory()
  readonly inbox: QueuedInboundMessage[] = []
  readonly identity: { name: string }
  readonly state: AgentState

  constructor(options: AgentRuntimeOptions) {
    this.brain = options.brain
    this.memory = options.memory
    this.identity = { name: options.identityName ?? '' }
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

  async stepOnce(signal?: AbortSignal): Promise<string | null> {
    const next = this.inbox.shift()
    if (!next) return null
    this.shortTerm.append({
      role: 'user',
      content: next.content,
      source: next.source,
    })
    const recalled = await this.memory.search({ query: next.content, top_k: 5 }, signal)
    const context =
      recalled.length > 0
        ? `Relevant memories:\n${recalled.map((m) => `- ${m.content}`).join('\n')}`
        : ''
    const response = await this.brain.think([...this.shortTerm.all()], context, signal)
    this.shortTerm.append({
      role: 'assistant',
      content: response.content,
      usage: response.usage,
      recalled_memory_ids: recalled.map((m) => m.id),
    })
    this.state.current_provider = response.provider
    this.state.current_model = response.model
    this.state.cycle_count += 1
    return response.content
  }
}
