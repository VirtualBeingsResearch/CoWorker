import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { ProviderNotFoundError, type Brain } from '../brain.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import type { ShortTermMemory } from '../context/shortTerm.js'
import type { MarkdownAssetLoader } from '../runtime/assets.js'
import type { AgentState } from '../agent.js'
import { isSleepState, type SleepExitOutcome, type SleepState } from '../attention/types.js'
import { estimateTextTokens } from '../context/tokenUtils.js'
import { nowFormatted, shortLocalTime } from '../runtime/localTime.js'
import { RestartRequestedError, type Tool } from './registry.js'

const MAX_SINGLE_PIN_TOKENS = 5_000
const MAX_TOTAL_PINNED_TOKENS = 15_000
/** Characters of a pinned item's content shown as its one-line preview. */
const PIN_PREVIEW_CHARS = 80

const log = getLogger('core.tools.system')

export interface RestartCheckResult {
  ok: boolean
  error?: string
  timedOut?: boolean
}

export interface SystemToolsOptions {
  brain: Brain
  shortTerm: ShortTermMemory
  state: AgentState
  inbox: InboxWatcher
  skills?: MarkdownAssetLoader | null
  passiveMode?: boolean
  validateBeforeRestart?: () => Promise<RestartCheckResult>
  onRestartRequested?: () => void
  onModelSwitched?: (provider: string, model: string) => void
  /**
   * Main line only: switches a sprite's model instead of the main line's.
   * `provider === ''` returns the sprite to inheriting the main line. Sprites
   * never receive this callback, so a `sprite_id` argument is refused there.
   */
  onSwitchSpriteModel?: (
    spriteId: string,
    provider: string,
    modelId: string,
  ) => { spriteId: string; name: string; provider: string; model: string }
  /**
   * Lets the subconscious prepare before `clear_short_term_memory` compresses,
   * like Python's `subconscious.notify_pre_compress`. `compressing` holds the
   * messages about to be summarized (without the open tool-call tail) and
   * `fullSnapshot` the whole primary list. A rejection never blocks the
   * compression.
   */
  onPreCompress?: (compressing: WireMessage[], fullSnapshot: WireMessage[]) => Promise<void>
  onSleepEnter?: (state: SleepState) => void
  onSleepExit?: (state: SleepState, outcome: SleepExitOutcome) => void
}

/**
 * The live prefix a full compression would summarize. While a tool runs, the
 * primary list ends with that tool's own open tool call; it is left alone so
 * the tool result appended below it stays structurally valid.
 */
function messagesToCompress(shortTerm: ShortTermMemory): WireMessage[] {
  const all = [...shortTerm.all()]
  const last = all.at(-1)
  const hasOpenToolTail = last?.role === 'assistant' && Boolean(last.tool_calls?.length)
  return hasOpenToolTail ? all.slice(0, -1) : all
}

/**
 * Core built-in system & autonomous tools matching Python's `system_tools.py`,
 * `breathe_tool.py`, `pinned_context_tool.py`, and `skill_tools.py`.
 */
export function createPinnedContextTool(shortTerm: ShortTermMemory): Tool {
  return {
    definition: {
      name: 'manage_pinned_context',
      description: '管理跨记忆压缩常驻上下文的 pinned items（pin / unpin / list）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pin', 'unpin', 'list'] },
          pin_id: { type: 'string' },
          label: { type: 'string' },
          content: { type: 'string' },
          file_path: { type: 'string' },
        },
        required: ['action'],
      },
    },
    async execute(args) {
      const action = String(args['action'] ?? '')
      if (action === 'list') {
        const items = shortTerm.listPinned()
        if (items.length === 0) return tr('tool_result.pin.none')
        const lines = [tr('tool_result.pin.list_title', { count: items.length })]
        let totalTokens = 0
        for (const item of items) {
          const tokens = estimateTextTokens(item.content)
          totalTokens += tokens
          const source = item.file_path
            ? tr('tool_result.pin.source', { path: item.file_path })
            : ''
          const suffix = item.system_managed ? tr('tool_result.pin.system_suffix') : ''
          lines.push(
            tr('tool_result.pin.list_item', {
              id: item.pin_id,
              label: `${item.label}${suffix}`,
              tokens,
              time: shortLocalTime(item.created_at),
              source,
            }),
          )
          // A short one-line preview shows what the pin holds without reading it in full.
          const preview = item.content.slice(0, PIN_PREVIEW_CHARS).replace(/\n/g, ' ')
          lines.push(`  ${preview}${item.content.length > PIN_PREVIEW_CHARS ? '...' : ''}`)
        }
        lines.push(tr('tool_result.pin.total', { tokens: totalTokens }))
        return lines.join('\n')
      }
      if (action === 'pin') {
        const pinId = String(args['pin_id'] ?? '').trim()
        if (!pinId) throw new Error(tr('tool_result.pin.needs_id'))
        const existing = shortTerm.listPinned().find((p) => p.pin_id === pinId)
        if (existing?.system_managed) throw new Error(tr('tool_result.pin.system_managed'))
        const label = String(args['label'] ?? '').trim()
        if (!label) throw new Error(tr('tool_result.pin.needs_label'))
        const filePath = typeof args['file_path'] === 'string' ? args['file_path'].trim() : ''
        let content = typeof args['content'] === 'string' ? args['content'] : ''
        if (!content && filePath) {
          const resolved = path.resolve(filePath)
          if (!existsSync(resolved)) {
            throw new Error(
              tr('tool_result.pin.read_failed', { error: `File not found: ${filePath}` }),
            )
          }
          content = readFileSync(resolved, 'utf8')
        }
        if (!content) throw new Error(tr('tool_result.pin.needs_content'))
        const tokens = estimateTextTokens(content)
        if (tokens > MAX_SINGLE_PIN_TOKENS) {
          throw new Error(
            tr('tool_result.pin.single_too_large', {
              tokens,
              limit: MAX_SINGLE_PIN_TOKENS,
            }),
          )
        }
        const allBefore = shortTerm.listPinned()
        let existingUserTokens = allBefore
          .filter((item) => !item.system_managed)
          .reduce((sum, item) => sum + estimateTextTokens(item.content), 0)
        if (existing) {
          existingUserTokens -= estimateTextTokens(existing.content)
        }
        const projectedTotal = existingUserTokens + tokens
        if (projectedTotal > MAX_TOTAL_PINNED_TOKENS) {
          throw new Error(
            tr('tool_result.pin.total_too_large', {
              tokens: projectedTotal,
              limit: MAX_TOTAL_PINNED_TOKENS,
            }),
          )
        }
        const { created } = shortTerm.pin(pinId, label, content, {
          filePath: filePath || null,
          systemManaged: false,
        })
        const allPinned = shortTerm.listPinned()
        return tr('tool_result.pin.saved', {
          action: tr(created ? 'tool_result.pin.added' : 'tool_result.pin.updated'),
          label,
          id: pinId,
          tokens,
          count: allPinned.length,
          total: projectedTotal,
        })
      }
      if (action === 'unpin') {
        const pinId = String(args['pin_id'] ?? '').trim()
        if (!pinId) throw new Error(tr('tool_result.pin.unpin_needs_id'))
        const existing = shortTerm.listPinned().find((p) => p.pin_id === pinId)
        if (existing?.system_managed) throw new Error(tr('tool_result.pin.system_managed'))
        if (!shortTerm.unpin(pinId)) {
          const ids = shortTerm.listPinned().map((p) => p.pin_id)
          const hint =
            ids.length > 0
              ? tr('tool_result.pin.current', { ids: ids.join(', ') })
              : tr('tool_result.pin.none')
          throw new Error(tr('tool_result.pin.missing', { id: pinId, hint }))
        }
        return tr('tool_result.pin.unpinned', { id: pinId, count: shortTerm.listPinned().length })
      }
      throw new Error(tr('tool_result.common.unknown_action', { action }))
    },
  }
}

export function createSystemTools(options: SystemToolsOptions): Tool[] {
  const { brain, shortTerm, state, inbox, skills } = options

  const sleepTool: Tool = {
    definition: {
      name: 'sleep',
      activityKind: 'sleep',
      description:
        '进入休眠并声明当前休眠态（必填 state：idle 表示忙完空闲待命，waiting 表示等待异步工具/泡泡/回复的间隙）。传 seconds>0 时休眠指定秒数；passive 模式下传 0 表示等待下一次可唤醒事件。',
      parameters: {
        type: 'object',
        properties: {
          state: {
            type: 'string',
            enum: ['idle', 'waiting'],
            description:
              '休眠状态（必填）：idle=已结束当前工作、空闲待命；waiting=仍在任务中途，等待后台异步工具、泡泡或回复回注。',
          },
          seconds: { type: 'integer', default: 30, description: '休眠秒数' },
        },
        required: ['state'],
      },
    },
    async execute(args, ctx) {
      const rawState = typeof args['state'] === 'string' ? args['state'].trim() : ''
      if (!isSleepState(rawState)) {
        throw new Error(
          tr('tool_result.system.sleep_invalid_state', { state: rawState || '(missing)' }),
        )
      }
      const sleepState: SleepState = rawState
      const rawSec = typeof args['seconds'] === 'number' ? Math.trunc(args['seconds']) : 30
      const nowStr = nowFormatted()
      const indefinite = rawSec <= 0
      const isPassive = options.passiveMode !== undefined ? options.passiveMode : state.passive_mode
      if (indefinite && !isPassive) {
        log.info('sleep(0) ignored (not in passive mode)')
        return tr('tool_result.system.sleep_zero', { time: nowStr })
      }
      if (ctx.signal?.aborted) {
        return tr('tool_result.system.slept', { seconds: 0, time: nowFormatted() })
      }
      state.is_sleeping = true
      state.sleep_state = sleepState
      let outcome: SleepExitOutcome = 'aborted'
      try {
        if (indefinite) {
          log.info(`Sleeping (${sleepState}) until next external event`)
        } else {
          log.info(`Entering sleep mode (${sleepState}) for ${rawSec}s`)
        }
        options.onSleepEnter?.(sleepState)
        const woken = indefinite
          ? await inbox.waitForMessage(undefined, ctx.signal)
          : await inbox.waitForMessage(rawSec * 1000, ctx.signal)
        outcome = ctx.signal?.aborted ? 'aborted' : woken ? 'woken' : 'timeout'
        if (woken) {
          return tr('tool_result.system.sleep_woken', { time: nowFormatted() })
        }
        return tr('tool_result.system.slept', { seconds: rawSec, time: nowFormatted() })
      } finally {
        state.is_sleeping = false
        state.sleep_state = null
        options.onSleepExit?.(sleepState, outcome)
      }
    },
  }

  const breatheTool: Tool = {
    definition: {
      name: 'breathe',
      description: '什么也不做，只是静静待一会儿。用于确认当前状态并结束一轮自主思考。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      return tr('tool_result.common.breathe')
    },
  }

  const switchModelTool: Tool = {
    runtimeState: () => {
      const providers = brain.listProviders()
      return tr('prefix.switch_model_state', {
        providers: providers.length > 0 ? providers.join(', ') : tr('prefix.none'),
      })
    },
    // Static schema: available provider instances are surfaced via `runtimeState`
    // (`[TOOL_STATE]` at epoch lock + `[Capability Update]` mid-epoch) so adding
    // or removing providers never mutates the frozen tool prefix.
    definition: {
      name: 'switch_model',
      description: '热切换 LLM 模型，立即生效无需重启。',
      parameters: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            description: options.onSwitchSpriteModel
              ? 'LLM 提供商实例名；切换精灵时留空表示让它跟随主线'
              : 'LLM 提供商实例名',
          },
          model_id: {
            type: 'string',
            description: '模型 ID；省略则使用该 provider 的默认模型',
          },
          ...(options.onSwitchSpriteModel
            ? {
                sprite_id: {
                  type: 'string',
                  description:
                    '主线专用：要切换模型的精灵 ID（spr_... 或 sprite:spr_...）；省略则切换主线自己',
                },
              }
            : {}),
        },
        required: ['provider'],
      },
    },
    async execute(args) {
      const provider = String(args['provider'] ?? '').trim()
      const modelId = typeof args['model_id'] === 'string' ? args['model_id'] : ''
      const requestedSprite = String(args['sprite_id'] ?? '').trim()
      try {
        if (requestedSprite) {
          if (!options.onSwitchSpriteModel) {
            throw new Error(tr('tool_result.system.sprite_model_forbidden'))
          }
          const spriteId = requestedSprite.startsWith('sprite:')
            ? requestedSprite.slice('sprite:'.length)
            : requestedSprite
          const result = options.onSwitchSpriteModel(spriteId, provider, modelId)
          return tr(
            provider
              ? 'tool_result.system.sprite_model_switched'
              : 'tool_result.system.sprite_model_inherited',
            {
              name: result.name,
              sprite: `sprite:${result.spriteId}`,
              provider: result.provider,
              model: result.model,
            },
          )
        }
        brain.switchModel(provider, modelId)
        state.current_provider = brain.currentProvider
        state.current_model = brain.currentModel
        options.onModelSwitched?.(brain.currentProvider, brain.currentModel)
        return `Switched to ${brain.currentProvider}/${brain.currentModel}`
      } catch (err) {
        if (err instanceof ProviderNotFoundError) {
          const providers = brain.listProviders()
          throw new Error(
            tr('tool_result.system.switch_model_provider_not_found', {
              provider: err.provider,
              available: providers.length > 0 ? providers.join(', ') : tr('prefix.none'),
            }),
            { cause: err },
          )
        }
        throw err
      }
    },
  }

  const getContextTool: Tool = {
    definition: {
      name: 'get_context',
      activityKind: 'explore',
      description: '获取当前运行上下文：当前时间、运行周期数、使用的模型、当前消息数。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      const now = nowFormatted()
      const model = `${brain.currentProvider}/${brain.currentModel}`
      let content = tr('tool_result.system.context', {
        time: now,
        cycles: state.cycle_count,
        model,
        messages: shortTerm.all().length,
      })
      // The budget section appears once the ContextBudgetMonitor has taken a sample.
      const budget = shortTerm.contextBudget
      if (budget) {
        content += `\n\n${tr('tool_result.system.context_budget', {
          authored: budget.model_authored_tokens,
          window: budget.window_tokens,
          percent: (budget.ratio * 100).toFixed(1),
          model_pins: budget.model_pin_tokens,
          thinking: budget.thinking_tokens,
        })}`
      }
      return content
    },
  }

  const restartSelfTool: Tool = {
    definition: {
      name: 'restart_self',
      description: '请求安全重启进程，保持短期记忆持久化。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      if (options.validateBeforeRestart) {
        const check = await options.validateBeforeRestart()
        if (check.timedOut) {
          throw new Error(tr('tool_result.system.restart_check_timeout'))
        }
        if (!check.ok) {
          throw new Error(
            tr('tool_result.system.restart_check_failed', {
              error: check.error ?? 'validation failed',
            }),
          )
        }
      }
      state.restart_requested = true
      options.onRestartRequested?.()
      throw new RestartRequestedError()
    },
  }

  const clearShortTermTool: Tool = {
    definition: {
      name: 'clear_short_term_memory',
      description: '将当前短期记忆主消息列表全量压缩进记忆树，释放上下文空间但保留 pinned items。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      // "Nothing to compress" is decided before "already compressing", as in Python.
      const toSummarize = messagesToCompress(shortTerm)
      if (toSummarize.length === 0) {
        return tr('tool_result.system.compress_empty')
      }
      if (shortTerm.compressionInProgress) {
        return tr('tool_result.system.compress_busy')
      }

      if (options.onPreCompress) {
        try {
          await options.onPreCompress(toSummarize, [...shortTerm.all()])
        } catch (err) {
          // The subconscious must never keep the compression from happening.
          log.warn('Pre-compress subconscious notification failed:', err)
        }
        // The notification can take a while; another pass may have started meanwhile.
        if (shortTerm.compressionInProgress) {
          return tr('tool_result.system.compress_busy')
        }
      }

      // A pass that ran during the notification may already have taken everything.
      if (shortTerm.compressPreview(0).length === 0) {
        return tr('tool_result.system.compress_empty')
      }

      // Half in the background: the tool returns at once, the next model request
      // already sees the compressed context, and the inbox learns when it is done.
      // `keepTailCount: 0` makes this a full compression; left undefined, the
      // store would select a proportional slice as it does for automatic passes.
      const startedAt = Date.now()
      const pass = shortTerm.compressMessages(brain, { trigger: 'tool', keepTailCount: 0 })
      void pass.then(
        (count) => {
          inbox.push({
            participant_id: 'system',
            source: 'memory_compression',
            content: tr('notification.full_compression_done', {
              count,
              seconds: ((Date.now() - startedAt) / 1000).toFixed(1),
            }),
          })
        },
        (err: unknown) => {
          const error = `${err instanceof Error ? err.name : 'Error'}: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`
          log.warn(tr('memory.full_compression_failed', { error }), err)
          inbox.push({
            participant_id: 'system',
            source: 'memory_compression',
            content: tr('memory.full_compression_failed', { error }),
          })
        },
      )
      return tr('tool_result.system.compress_started')
    },
  }

  const managePinnedContextTool = createPinnedContextTool(shortTerm)

  const getSkillTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'get_skill',
      description: '读取指定名称的 Skill 完整正文。',
      parameters: {
        type: 'object',
        properties: { skill_name: { type: 'string', description: 'Skill 名称' } },
        required: ['skill_name'],
      },
    },
    async execute(args) {
      // `name` stays accepted for callers that used it before the parameter was renamed.
      const name = String(args['skill_name'] ?? args['name'] ?? '').trim()
      if (!skills) throw new Error(`Skill loader not configured`)
      const asset = skills.get(name) ?? skills.loadAll().find((s) => s.name === name)
      if (!asset) {
        const avail =
          skills
            .list()
            .map((s) => s.name)
            .join(', ') || '(none)'
        throw new Error(`Skill '${name}' not found. Available: ${avail}`)
      }
      return asset.body
    },
  }

  return [
    sleepTool,
    breatheTool,
    switchModelTool,
    getContextTool,
    restartSelfTool,
    clearShortTermTool,
    managePinnedContextTool,
    getSkillTool,
  ]
}
