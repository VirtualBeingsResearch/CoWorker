import type { MemoryRecord, WireMessage } from '@coworker/contracts'
import type { MemoryEngine } from '@coworker/memory'
import { tr } from '@coworker/i18n'
import type { MarkdownAsset, MarkdownAssetLoader } from '../assets.js'
import type { Brain } from '../brain.js'
import type { Bubble, BubbleStore } from '../bubble.js'
import type { BubbleHandoffMatcher, HandoffCommunicateAdapter } from '../bubbleHandoff.js'
import { BubbleHandoffMatcher as DefaultHandoffMatcher } from '../bubbleHandoff.js'
import {
  BubbleMiniLoop,
  bubbleShortTermOptionsFrom,
  type BubbleShortTermOptions,
} from '../bubbleLoop.js'
import type { InboxWatcher } from '../inboxWatcher.js'
import { estimateMessageTokens, type ShortTermMemory } from '../shortTerm.js'
import type { SystemPromptBuilder } from '../systemPrompt.js'
import type { UsageStatsStore } from '../usageStats.js'
import type { BrowserSessionStore } from './browserTools.js'
import type { Tool, ToolRegistry } from './registry.js'

export interface BubbleToolsOptions {
  store: BubbleStore
  shortTerm: ShortTermMemory
  parentBrain: Brain
  fullRegistry: ToolRegistry
  systemPromptBuilder: SystemPromptBuilder
  inbox: InboxWatcher
  logsDir?: string
  palaces?: MarkdownAssetLoader | null
  skills?: MarkdownAssetLoader | null
  memory?: MemoryEngine | null
  communicateAdapter?: HandoffCommunicateAdapter | null
  resolveParticipantId?: (rawId: string) => string
  liveStreamTransport?: (participantId: string) => string | null
  handoffMatcher?: BubbleHandoffMatcher
  maintainPlaceholders?: () => Promise<void>
  workspaceRoot?: string
  defaultThinking?: boolean | (() => boolean)
  usageStats?: UsageStatsStore | null
  /** Browser sessions a bubble closes for itself when it ends. */
  browserSessions?: BrowserSessionStore | null
  /** Longest image edge for the `visual_analyze` a bubble rebuilds on its brain. */
  imageMaxDimension?: number
  /** Hard timeout of the bubbles' code jobs, the main thread's `AGENT__CODE_HARD_TIMEOUT`. */
  codeHardTimeoutMs?: number
  /**
   * Short-term memory budget a bubble inherits. Defaults to the effective
   * budget of `shortTerm`, so a bubble compresses like the main line.
   */
  shortTermOptions?: BubbleShortTermOptions
  /** Inline character budget for one bubble tool result; `<= 0` disables folding. */
  toolResultFoldChars?: number
}

function resolveBubbleModelConfig(
  parentBrain: Brain,
  provider: string,
  model: string,
): { provider: string; model: string } {
  const resolvedProvider = provider.trim() || parentBrain.currentProvider
  if (model.trim()) return { provider: resolvedProvider, model: model.trim() }
  if (resolvedProvider === parentBrain.currentProvider) {
    return { provider: resolvedProvider, model: parentBrain.currentModel }
  }
  const provObj = parentBrain.getProvider(resolvedProvider)
  return {
    provider: resolvedProvider,
    model: provObj?.defaultModel ?? '',
  }
}

export function startBubbleMiniLoop(
  bubble: Bubble,
  options: {
    parentBrain: Brain
    fullRegistry: ToolRegistry
    systemPromptBuilder: SystemPromptBuilder
    store: BubbleStore
    inbox: InboxWatcher
    logsDir?: string
    memory?: MemoryEngine | null
    communicateAdapter?: HandoffCommunicateAdapter | null
    maintainPlaceholders?: () => Promise<void>
    workspaceRoot?: string
    usageStats?: UsageStatsStore | null
    browserSessions?: BrowserSessionStore | null
    imageMaxDimension?: number
    codeHardTimeoutMs?: number
    shortTermOptions?: BubbleShortTermOptions
    toolResultFoldChars?: number
  },
): void {
  if (!bubble.brain) {
    throw new Error(tr('tool_result.bubble.brain_missing', { id: bubble.id }))
  }
  const miniLoop = new BubbleMiniLoop({
    bubble,
    brain: bubble.brain,
    toolRegistry: options.fullRegistry,
    systemPrompt: options.systemPromptBuilder.build(),
    bubbleStore: options.store,
    inboxWatcher: options.inbox,
    logsDir: options.logsDir,
    memory: options.memory,
    communicateAdapter: options.communicateAdapter,
    maintainPlaceholders: options.maintainPlaceholders,
    workspaceRoot: options.workspaceRoot,
    usageStats: options.usageStats,
    browserSessions: options.browserSessions,
    imageMaxDimension: options.imageMaxDimension,
    codeHardTimeoutMs: options.codeHardTimeoutMs,
    shortTermOptions: options.shortTermOptions,
    toolResultFoldChars: options.toolResultFoldChars,
  })
  bubble.promise = miniLoop.run()
}

/**
 * 6 Python-aligned Bubble orchestration tools:
 * `bubble_spawn`, `bubble_check`, `bubble_send`, `bubble_cancel`, `bubble_list`, `bubble_done`.
 */
export function createBubbleTools(options: BubbleToolsOptions): Tool[] {
  const {
    store,
    shortTerm,
    parentBrain,
    fullRegistry,
    systemPromptBuilder,
    inbox,
    logsDir,
    palaces,
    skills,
    memory,
    communicateAdapter,
    resolveParticipantId,
    liveStreamTransport,
    maintainPlaceholders,
    workspaceRoot,
    usageStats,
    browserSessions,
    imageMaxDimension,
    codeHardTimeoutMs,
    shortTermOptions,
    toolResultFoldChars,
  } = options
  const bubbleShortTermOptions = shortTermOptions ?? bubbleShortTermOptionsFrom(shortTerm)
  const handoffMatcher = options.handoffMatcher ?? new DefaultHandoffMatcher()

  const shouldUseHandoffTransparency = (participantId: string): boolean => {
    const transport = liveStreamTransport ? liveStreamTransport(participantId) : null
    return handoffMatcher.matches(participantId, { streamTransport: transport })
  }

  const injectPalaces = async (
    bubble: Bubble,
    resolvedPalaces: MarkdownAsset[],
    goal: string,
  ): Promise<void> => {
    const allTags: string[] = []
    const critLoaded: string[] = []
    const relatedAll: string[] = []
    for (const palace of resolvedPalaces) {
      for (const tag of palace.memoryTags) {
        if (!allTags.includes(tag)) allTags.push(tag)
      }
      for (const rs of palace.relatedSkills) {
        if (!relatedAll.includes(rs)) relatedAll.push(rs)
      }
      if (skills) {
        for (const sname of palace.criticalSkills) {
          const skill = skills.get(sname) ?? skills.loadAll().find((s) => s.name === sname)
          if (!skill) continue
          critLoaded.push(sname)
          bubble.forked_context.push({
            role: 'system',
            content: tr('tool_result.bubble.palace_skill', {
              palace: palace.name,
              skill: sname,
              body: skill.body,
            }),
          })
        }
      }
      bubble.forked_context.push({
        role: 'system',
        content: tr('tool_result.bubble.palace', {
          palace: palace.name,
          body: palace.body,
        }),
      })
    }
    bubble.palace_tags = allTags

    let recalled: MemoryRecord[] = []
    if (allTags.length > 0 && memory) {
      try {
        recalled = await memory.search({ query: goal, tags: allTags, top_k: 8 })
      } catch {
        recalled = []
      }
      if (recalled.length > 0) {
        const lines = [tr('tool_result.bubble.palace_memory', { tags: allTags.join(', ') })]
        recalled.forEach((m, idx) => {
          lines.push(
            tr('tool_result.bubble.memory_item', {
              index: idx + 1,
              id: m.id,
              category: m.category,
              content: m.content,
            }),
          )
        })
        bubble.forked_context.push({
          role: 'system',
          content: lines.join('\n'),
          recalled_memory_ids: recalled.map((m) => m.id),
        })
      }
    }

    bubble.palace_injection = {
      palaces: resolvedPalaces.map((p) => p.name),
      tags: allTags,
      critical_skills: critLoaded,
      related_skills: relatedAll,
      recalled: recalled.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        metadata: m.metadata,
      })),
    }
  }

  const bubbleSpawnTool: Tool = {
    definition: {
      name: 'bubble_spawn',
      description:
        '创建一个独立的「思考泡泡」并发执行子任务，有独立的 LLM 实例，可并行运行。若传入 bubble_id 则续跑已完成、超时、出错或重启中断的泡泡，并恢复其完整上下文；默认继承短期记忆快照（fresh_start=true 则全新开始仅保留 pinned）。支持挂载 palaces（记忆宫殿）与绑定 participant_id/conversation_id。',
      parameters: {
        type: 'object',
        properties: {
          goal: {
            type: 'string',
            description:
              '新建泡泡的具体目标；未传 bubble_id 时必填。传入 bubble_id 续跑时作为可选续跑指令。',
          },
          bubble_id: {
            type: 'string',
            description: '要续跑的泡泡 ID（已完成、超时、出错或重启中断）；传入后不新建泡泡。',
          },
          max_cycles: {
            type: 'integer',
            description: '新建时的最大执行轮次；续跑时的额外轮次（1-50），默认 10。',
            default: 10,
          },
          fresh_start: {
            type: 'boolean',
            description: '全新开始：不继承当前对话历史，仅保留 pinned context，默认 false。',
            default: false,
          },
          palaces: {
            type: 'array',
            items: { type: 'string' },
            description: '挂载的记忆宫殿名称列表（见 [PALACES]）。',
          },
          participant_id: {
            type: 'string',
            description: '该任务服务的对象 id（后续该对象的消息会在无歧义时直接转交给此泡泡）。',
          },
          conversation_id: {
            type: 'string',
            description: '可选的会话 ID。与 participant_id 一同绑定。',
          },
          thinking: {
            type: 'boolean',
            description: '是否启用扩展思考模式，默认 true。',
            default: true,
          },
          provider: {
            type: 'string',
            description: '泡泡创建时使用的模型 provider；留空继承主线程。',
          },
          model: {
            type: 'string',
            description: '泡泡创建时使用的模型；留空继承主线程。',
          },
        },
        required: [],
      },
    },
    async execute(args) {
      const bubbleId = typeof args['bubble_id'] === 'string' ? args['bubble_id'].trim() : ''
      const goal = typeof args['goal'] === 'string' ? args['goal'] : ''
      const rawMaxCycles = args['max_cycles']

      if (bubbleId) {
        const parsedCycles = rawMaxCycles === undefined ? 10 : Number(rawMaxCycles)
        if (!Number.isInteger(parsedCycles)) {
          throw new Error(tr('tool_result.bubble.max_cycles_integer'))
        }
        const requestedCycles = Math.max(1, Math.min(parsedCycles, BubbleMiniLoop.CYCLES_HARD_CAP))
        const prev = store.get(bubbleId)
        const prevMax = prev?.max_cycles ?? 0
        const resumed = store.resume(bubbleId, {
          additionalCycles: requestedCycles,
          maxCyclesCap: BubbleMiniLoop.CYCLES_HARD_CAP,
        })
        if (typeof resumed === 'string') {
          throw new Error(resumed)
        }
        try {
          // A bubble restored from disk has no live Brain. Rebuild it from the
          // configured model; if that provider is gone, fall back to the
          // parent's active provider/model instead of failing the resume.
          if (!resumed.brain) {
            let provider = resumed.provider
            let model = resumed.model
            if (!parentBrain.getProvider(provider)) {
              provider = parentBrain.currentProvider
              model = parentBrain.currentModel
              resumed.provider = provider
              resumed.model = model
            }
            if (!parentBrain.getProvider(provider)) {
              throw new Error(tr('tool_result.bubble.unknown_provider', { provider }))
            }
            resumed.brain = parentBrain.cloneForBubble({
              provider,
              model,
              thinking: resumed.thinking,
            })
            store.saveSnapshot(resumed)
          }
          if (goal.trim()) {
            resumed.inbox.push({
              kind: 'bubble_message',
              sender_id: tr('tool_result.bubble.sender_main'),
              message: goal.trim(),
            })
          }
          resumed.handoff_transparency =
            resumed.handoff_transparency || shouldUseHandoffTransparency(resumed.participant_id)
          startBubbleMiniLoop(resumed, {
            parentBrain,
            fullRegistry,
            systemPromptBuilder,
            store,
            inbox,
            logsDir,
            memory,
            communicateAdapter,
            maintainPlaceholders,
            workspaceRoot,
            usageStats,
            browserSessions,
            imageMaxDimension,
            codeHardTimeoutMs,
            shortTermOptions: bubbleShortTermOptions,
            toolResultFoldChars,
          })
        } catch (err) {
          resumed.status = 'error'
          resumed.error = tr('tool_result.bubble.resume_failed', {
            error: err instanceof Error ? err.message : String(err),
          })
          store.markDone(resumed)
          throw new Error(resumed.error, { cause: err })
        }
        const added = resumed.max_cycles - prevMax
        const instruction = goal.trim() ? tr('tool_result.bubble.resume_instruction') : ''
        return tr('tool_result.bubble.resumed', {
          id: resumed.id,
          count: resumed.resume_count,
          before: prevMax,
          after: resumed.max_cycles,
          added,
          instruction,
        })
      }

      if (!goal.trim()) {
        throw new Error(tr('tool_result.bubble.needs_goal'))
      }

      let resolvedParticipantId =
        typeof args['participant_id'] === 'string' ? args['participant_id'].trim() : ''
      if (resolvedParticipantId && resolveParticipantId) {
        resolvedParticipantId = resolveParticipantId(resolvedParticipantId)
      }
      const conversationId =
        typeof args['conversation_id'] === 'string' ? args['conversation_id'].trim() : ''
      const freshStart = Boolean(args['fresh_start'])
      const defaultThinking =
        typeof options.defaultThinking === 'function'
          ? options.defaultThinking()
          : (options.defaultThinking ?? true)
      const thinking = typeof args['thinking'] === 'boolean' ? args['thinking'] : defaultThinking
      const maxCycles = Math.max(
        1,
        Math.min(
          typeof rawMaxCycles === 'number' && Number.isFinite(rawMaxCycles)
            ? Math.trunc(rawMaxCycles)
            : 10,
          BubbleMiniLoop.CYCLES_HARD_CAP,
        ),
      )

      const resolved = resolveBubbleModelConfig(
        parentBrain,
        typeof args['provider'] === 'string' ? args['provider'] : '',
        typeof args['model'] === 'string' ? args['model'] : '',
      )
      if (!parentBrain.getProvider(resolved.provider)) {
        throw new Error(tr('tool_result.bubble.unknown_provider', { provider: resolved.provider }))
      }
      if (!resolved.model) {
        throw new Error(tr('tool_result.bubble.provider_no_model', { provider: resolved.provider }))
      }

      const rawPalaces = Array.isArray(args['palaces'])
        ? args['palaces'].map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      const resolvedPalaces: MarkdownAsset[] = []
      if (rawPalaces.length > 0) {
        if (!palaces) {
          throw new Error(tr('tool_result.bubble.palaces_disabled'))
        }
        palaces.loadAll()
        for (const pname of rawPalaces) {
          const palace = palaces.get(pname)
          if (!palace) {
            const available =
              palaces
                .list()
                .map((p) => p.name)
                .join(', ') || tr('tool_result.bubble.none')
            throw new Error(tr('tool_result.bubble.palace_missing', { name: pname, available }))
          }
          resolvedPalaces.push(palace)
        }
      }

      const forkedContext: WireMessage[] = freshStart
        ? shortTerm.pinnedAsMessages()
        : [...shortTerm.all()]

      const created = store.create({
        goal,
        forkedContext,
        maxCycles,
        provider: resolved.provider,
        model: resolved.model,
        thinking,
      })
      if (typeof created === 'string') {
        throw new Error(created)
      }
      const bubble = created
      bubble.forked_tree = [...shortTerm.listTreeNodes()]
      bubble.pinned_items = shortTerm.listPinned().map((p) => ({ ...p }))
      bubble.fresh_start = freshStart
      bubble.participant_id = resolvedParticipantId
      bubble.conversation_id = conversationId
      bubble.handoff_transparency = shouldUseHandoffTransparency(bubble.participant_id)
      bubble.palaces = resolvedPalaces.map((p) => p.name)

      if (!freshStart) {
        const primary = shortTerm.all()
        const last = primary.at(-1)
        if (last?.role === 'assistant' && last.tool_calls && last.tool_calls.length > 0) {
          for (const tc of last.tool_calls) {
            const fn = (tc['function'] as Record<string, unknown> | undefined) ?? {}
            const tcName = String(fn['name'] ?? '')
            const tcArgs = String(fn['arguments'] ?? '')
            const tcId = String(tc['id'] ?? '')
            const content =
              tcName === 'bubble_spawn' && tcArgs.includes(goal)
                ? tr('tool_result.bubble.forked', { id: bubble.id })
                : tr('tool_result.bubble.tool_after_fork', { name: tcName })
            bubble.forked_context.push({
              role: 'tool',
              content,
              tool_call_id: tcId,
            })
          }
        }
      }

      if (resolvedPalaces.length > 0) {
        await injectPalaces(bubble, resolvedPalaces, goal)
      }

      bubble.brain = parentBrain.cloneForBubble({
        provider: bubble.provider,
        model: bubble.model,
        thinking,
      })
      // Capture the participant/palace/brain configuration at creation time so
      // a crash before the first cycle still resumes with the same context.
      store.saveSnapshot(bubble)
      const forkedTokens = bubble.forked_context.reduce(
        (sum, m) => sum + estimateMessageTokens(m),
        0,
      )
      startBubbleMiniLoop(bubble, {
        parentBrain,
        fullRegistry,
        systemPromptBuilder,
        store,
        inbox,
        logsDir,
        memory,
        communicateAdapter,
        maintainPlaceholders,
        workspaceRoot,
        usageStats,
        browserSessions,
        imageMaxDimension,
        codeHardTimeoutMs,
        shortTermOptions: bubbleShortTermOptions,
        toolResultFoldChars,
      })

      const contextDesc = freshStart
        ? tr('tool_result.bubble.fresh_context', { count: bubble.forked_context.length })
        : tr('tool_result.bubble.forked_context', {
            count: bubble.forked_context.length,
            tokens: forkedTokens,
          })
      const palaceDesc =
        resolvedPalaces.length > 0
          ? tr('tool_result.bubble.mounted_palaces', {
              names: resolvedPalaces.map((p) => p.name).join(', '),
            })
          : ''
      const thinkingDesc = thinking ? '' : tr('tool_result.bubble.fast_mode')
      const modelDesc = tr('tool_result.bubble.model', {
        provider: bubble.provider,
        model: bubble.model,
      })
      let communicationDesc = ''
      if (bubble.participant_id) {
        const conversation = bubble.conversation_id
          ? tr('tool_result.bubble.conversation', { conversation: bubble.conversation_id })
          : ''
        communicationDesc = tr('tool_result.bubble.binding', {
          participant: bubble.participant_id,
          conversation,
        })
        if (bubble.handoff_transparency) {
          communicationDesc += tr('tool_result.bubble.transparent')
        }
      }

      return tr('tool_result.bubble.created', {
        id: bubble.id,
        goal,
        cycles: maxCycles,
        context: contextDesc,
        palaces: palaceDesc,
        thinking: thinkingDesc,
        model: modelDesc,
        communication: communicationDesc,
      })
    },
  }

  const bubbleCheckTool: Tool = {
    definition: {
      name: 'bubble_check',
      description: '查询泡泡的当前状态、进度和结论预览。',
      parameters: {
        type: 'object',
        properties: { bubble_id: { type: 'string', description: '泡泡 ID' } },
        required: ['bubble_id'],
      },
    },
    async execute(args) {
      const bubbleId = String(args['bubble_id'] ?? '')
      const bubble = store.get(bubbleId)
      if (!bubble) {
        throw new Error(tr('tool_result.bubble.missing', { id: bubbleId }))
      }
      const lines = [
        tr('tool_result.bubble.check_header', {
          id: bubble.id,
          status: bubble.status,
          goal: bubble.goal,
          used: bubble.cycles_used,
          max: bubble.max_cycles,
          seconds: bubble.elapsedSeconds().toFixed(1),
          messages: bubble.inner_messages.length,
        }),
      ]
      if (bubble.participant_id) {
        lines.push(
          tr('tool_result.bubble.check_participant', { participant: bubble.participant_id }),
        )
      }
      if (bubble.conversation_id) {
        lines.push(
          tr('tool_result.bubble.check_conversation', { conversation: bubble.conversation_id }),
        )
      }
      if (bubble.handoff_transparency) {
        lines.push(tr('tool_result.bubble.check_transparency'))
      }
      if (bubble.palaces.length > 0) {
        lines.push(tr('tool_result.bubble.check_palaces', { palaces: bubble.palaces.join(', ') }))
      }
      if (bubble.provider || bubble.model) {
        lines.push(
          tr('tool_result.bubble.check_model', {
            provider: bubble.provider,
            model: bubble.model,
          }),
        )
      }
      lines.push(
        tr('tool_result.bubble.check_usage', {
          input: bubble.token_usage.input_tokens,
          output: bubble.token_usage.output_tokens,
          cached: bubble.token_usage.cached_tokens,
          reasoning: bubble.token_usage.reasoning_tokens,
        }),
      )
      lines.push(tr('tool_result.bubble.check_activity', { activity: bubble.activity }))
      if (bubble.checkpoint_count > 0) {
        lines.push(tr('tool_result.bubble.check_checkpoints', { count: bubble.checkpoint_count }))
      }
      if (bubble.resume_count > 0) {
        lines.push(tr('tool_result.bubble.check_resumes', { count: bubble.resume_count }))
      }
      if (bubble.status === 'timeout' && bubble.finished_at) {
        lines.push(
          store.timeoutResumeSeconds > 0
            ? tr('tool_result.bubble.check_resume_available')
            : tr('tool_result.bubble.check_resume_disabled'),
        )
      }
      if (bubble.partial_results.length > 0) {
        const last = bubble.partial_results.at(-1)!
        const preview = last.length > 300 ? `${last.slice(0, 300)}...` : last
        lines.push(tr('tool_result.bubble.check_latest_checkpoint', { result: preview }))
      }
      if (bubble.result) {
        const preview =
          bubble.result.length > 500 ? `${bubble.result.slice(0, 500)}...` : bubble.result
        lines.push(tr('tool_result.bubble.check_result', { result: preview }))
      }
      if (bubble.error) {
        lines.push(tr('tool_result.bubble.check_error', { error: bubble.error }))
      }
      return lines.join('\n')
    },
  }

  const bubbleSendTool: Tool = {
    definition: {
      name: 'bubble_send',
      description:
        "向泡泡（target='bbl_xxxx'）或主线程（target='main'）发送消息。消息将在目标的下一轮执行时注入其上下文。",
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: "目标：泡泡 ID 或 'main'" },
          message: { type: 'string', description: '发送的消息内容' },
        },
        required: ['target', 'message'],
      },
    },
    async execute(args) {
      const target = String(args['target'] ?? '')
      const message = String(args['message'] ?? '')
      if (target === 'main') {
        inbox.push({
          participant_id: 'system',
          content: tr('tool_result.bubble.from_main', { message }),
          source: 'system',
        })
        return tr('tool_result.bubble.pushed_main')
      }
      const bubble = store.get(target)
      if (!bubble) {
        throw new Error(tr('tool_result.bubble.missing', { id: target }))
      }
      if (bubble.isTerminal()) {
        throw new Error(tr('tool_result.bubble.terminal', { id: target, status: bubble.status }))
      }
      bubble.inbox.push({
        kind: 'bubble_message',
        sender_id: tr('tool_result.bubble.sender_main'),
        message,
      })
      return tr('tool_result.bubble.sent', { id: target })
    },
  }

  const bubbleCancelTool: Tool = {
    definition: {
      name: 'bubble_cancel',
      description: '取消正在运行的泡泡。',
      parameters: {
        type: 'object',
        properties: { bubble_id: { type: 'string', description: '泡泡 ID' } },
        required: ['bubble_id'],
      },
    },
    async execute(args) {
      const bubbleId = String(args['bubble_id'] ?? '')
      const bubble = store.get(bubbleId)
      if (!bubble) {
        throw new Error(tr('tool_result.bubble.missing', { id: bubbleId }))
      }
      if (bubble.isTerminal()) {
        return tr('tool_result.bubble.already_terminal', {
          id: bubbleId,
          status: bubble.status,
        })
      }
      store.cancel(bubbleId)
      return tr('tool_result.bubble.cancelled', { id: bubbleId })
    },
  }

  const bubbleListTool: Tool = {
    definition: {
      name: 'bubble_list',
      description: '列出所有活跃泡泡的状态概览。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      const active = store.listActive()
      if (active.length === 0) return tr('tool_result.bubble.none_active')
      const lines = [tr('tool_result.bubble.list_title', { count: active.length })]
      for (const b of active) {
        const tags: string[] = []
        if (b.participant_id) {
          tags.push(tr('tool_result.bubble.list_participant', { participant: b.participant_id }))
        }
        if (b.conversation_id) {
          tags.push(tr('tool_result.bubble.list_conversation', { conversation: b.conversation_id }))
        }
        if (b.handoff_transparency) {
          tags.push(tr('tool_result.bubble.list_transparency'))
        }
        if (b.palaces.length > 0) {
          tags.push(tr('tool_result.bubble.list_palaces', { palaces: b.palaces.join(',') }))
        }
        if (b.provider || b.model) {
          tags.push(tr('tool_result.bubble.list_model', { provider: b.provider, model: b.model }))
        }
        if (b.resume_count > 0) {
          tags.push(tr('tool_result.bubble.list_resumes', { count: b.resume_count }))
        }
        const tagStr = tags.length > 0 ? ` | ${tags.join(' ')}` : ''
        lines.push(
          tr('tool_result.bubble.list_item', {
            id: b.id,
            status: b.status,
            used: b.cycles_used,
            max: b.max_cycles,
            seconds: b.elapsedSeconds().toFixed(0),
            tags: tagStr,
            goal: b.goal.slice(0, 60),
          }),
        )
      }
      return lines.join('\n')
    },
  }

  const bubbleDoneTool: Tool = {
    definition: {
      name: 'bubble_done',
      description:
        '提交泡泡结论。checkpoint=false（默认）：提交最终结论并终止泡泡；checkpoint=true：打阶段检查点推送给主线后继续执行。',
      parameters: {
        type: 'object',
        properties: {
          result: { type: 'string', description: '本次结论' },
          checkpoint: { type: 'boolean', description: '是否打阶段检查点', default: false },
        },
        required: ['result'],
      },
    },
    async execute() {
      throw new Error(tr('tool_result.bubble.done_wrong_context'))
    },
  }

  return [
    bubbleSpawnTool,
    bubbleCheckTool,
    bubbleSendTool,
    bubbleCancelTool,
    bubbleListTool,
    bubbleDoneTool,
  ]
}
