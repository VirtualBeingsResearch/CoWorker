import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Bubble, BubbleStore } from '../bubble.js'
import type { SpriteManifest } from '../sprite.js'
import { isHostControlParticipant, spriteParticipantId } from '../spriteMessaging.js'
import type { SpriteCreateOptions, SpriteHandle, SpriteManager } from '../spriteManager.js'
import { cleanupIncompleteToolCalls } from '../shortTerm.js'
import type { Tool } from './registry.js'

/** The subset of `SpriteManager` the main-line sprite tools depend on. */
export type SpriteToolManager = Pick<
  SpriteManager,
  | 'create'
  | 'list'
  | 'getManifest'
  | 'getRuntime'
  | 'archive'
  | 'unarchive'
  | 'updateAuthorizedParticipants'
>

export interface SpriteToolsOptions {
  manager: SpriteToolManager
  bubbles: BubbleStore
}

export type SpritePromotionErrorCode = 'not_found' | 'conflict' | 'invalid'

/** Typed promotion failure so the admin API can map it to 404, 409, or 400. */
export class SpritePromotionError extends Error {
  constructor(
    readonly code: SpritePromotionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'SpritePromotionError'
  }
}

export interface PromoteBubbleToSpriteOptions {
  manager: SpriteToolManager
  bubbles: BubbleStore
  bubbleId: string
  name: string
  role: string
  systemPromptOverlay?: string
  spriteId?: string
  provider?: string
  model?: string
  thinkingEffort?: string | null
  palaces?: string[]
  /** Only used when the bubble's isolated workspace is not transferred. */
  workspacePath?: string
  transferParticipant?: boolean
  transferWorkspace?: boolean
}

export interface PromoteBubbleToSpriteResult {
  bubble: Bubble
  handle: SpriteHandle
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const trimmed = text(value)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return uniqueStrings(value.map((item) => String(item ?? '')))
}

function spriteRuntimeStatus(manager: SpriteToolManager, manifest: SpriteManifest): string {
  if (manifest.status === 'archived') return 'archived'
  const runtime = manager.getRuntime(manifest.id)
  if (runtime?.state.is_sleeping) return 'sleeping'
  return manifest.status
}

/** The inherited context of a bubble, plus its result/partial-results summary. */
function buildPromotionSeed(bubble: Bubble): WireMessage[] {
  const source =
    bubble.compressed_context && bubble.compressed_context.length > 0
      ? bubble.compressed_context
      : bubble.inner_messages.length > 0
        ? bubble.inner_messages
        : bubble.forked_context
  // A running bubble may have been captured between an assistant tool call and
  // its result; drop that dangling tail before seeding the sprite's memory.
  const seed = cleanupIncompleteToolCalls(source).messages.map((message) => ({ ...message }))
  const summaries: string[] = []
  if (bubble.result.trim()) summaries.push(bubble.result.trim())
  for (const partial of bubble.partial_results) {
    const value = partial.trim()
    if (value) summaries.push(value)
  }
  if (summaries.length > 0) {
    seed.push({
      role: 'user',
      content: tr('tool_result.sprite.promotion_context', {
        bubble: bubble.id,
        result: summaries.join('\n\n'),
      }),
      source: 'sprite_promotion',
    })
  }
  return seed
}

function workspaceArgument(value: unknown): string | undefined {
  const workspace = text(value)
  return workspace || undefined
}

function providerArguments(
  args: Record<string, unknown>,
): Pick<SpriteCreateOptions, 'provider' | 'model' | 'thinkingEffort'> {
  const thinkingEffort = text(args['thinking_effort'])
  return {
    provider: text(args['provider']) || undefined,
    model: text(args['model']) || undefined,
    thinkingEffort: thinkingEffort || null,
  }
}

function requireName(args: Record<string, unknown>): string {
  const name = text(args['name'])
  if (!name) throw new Error(tr('tool_result.sprite.name_required'))
  return name
}

/**
 * Shared promotion path for the main-line `bubble_promote` tool and the admin
 * `POST /bubbles/:bubble_id/promote` endpoint. It validates the source bubble,
 * creates the sprite, then links the bubble; a failed link archives the new
 * sprite so no orphan outlives the error.
 */
export async function promoteBubbleToSprite(
  options: PromoteBubbleToSpriteOptions,
): Promise<PromoteBubbleToSpriteResult> {
  const bubbleId = text(options.bubbleId)
  if (!bubbleId) {
    throw new SpritePromotionError('not_found', tr('tool_result.bubble.missing', { id: bubbleId }))
  }
  const bubble = options.bubbles.get(bubbleId)
  if (!bubble) {
    throw new SpritePromotionError('not_found', tr('tool_result.bubble.missing', { id: bubbleId }))
  }
  if (bubble.mode) {
    throw new SpritePromotionError('conflict', tr('tool_result.sprite.promotion_subconscious'))
  }
  if (bubble.status === 'cancelled') {
    throw new SpritePromotionError('conflict', tr('tool_result.sprite.promotion_cancelled'))
  }
  if (bubble.status === 'promoted') {
    throw new SpritePromotionError(
      'conflict',
      tr('tool_result.sprite.promotion_already_promoted', {
        id: bubble.id,
        sprite: spriteParticipantId(bubble.promoted_sprite_id),
      }),
    )
  }
  const name = text(options.name)
  if (!name) {
    throw new SpritePromotionError('invalid', tr('tool_result.sprite.name_required'))
  }
  const role = text(options.role)
  if (!role) {
    throw new SpritePromotionError('invalid', tr('tool_result.sprite.role_required'))
  }
  const palaces = uniqueStrings([...bubble.palaces, ...(options.palaces ?? [])])
  const transferParticipant =
    options.transferParticipant === true &&
    bubble.participant_id.trim() &&
    !isHostControlParticipant(bubble.participant_id)
      ? [bubble.participant_id.trim()]
      : []
  const workspacePath =
    options.transferWorkspace !== false &&
    bubble.workspace_mode !== 'shared' &&
    bubble.workspace_path.trim()
      ? bubble.workspace_path
      : workspaceArgument(options.workspacePath)
  const seedContext = buildPromotionSeed(bubble)

  let handle: SpriteHandle
  try {
    handle = options.manager.create({
      id: text(options.spriteId) || undefined,
      name,
      role,
      systemPromptOverlay: text(options.systemPromptOverlay) || undefined,
      provider: text(options.provider) || undefined,
      model: text(options.model) || undefined,
      thinkingEffort: text(options.thinkingEffort) || null,
      palaces,
      workspacePath,
      authorizedParticipants: transferParticipant,
      promotedFromBubbleId: bubble.id,
      seedContext,
    })
  } catch (err) {
    throw new SpritePromotionError('invalid', err instanceof Error ? err.message : String(err))
  }
  try {
    const promoted = await options.bubbles.promote(bubble.id, handle.manifest.id)
    if (typeof promoted === 'string') {
      throw new SpritePromotionError('conflict', promoted)
    }
  } catch (err) {
    // The sprite must not outlive a failed promotion link.
    try {
      await options.manager.archive(handle.manifest.id)
    } catch {
      // Preserve the original promotion failure.
    }
    throw err
  }
  return { bubble, handle }
}

/**
 * Main-line-only sprite orchestration. These tools are intentionally absent
 * from every bubble and sprite tool table: only the main line or a human
 * caretaker may create, promote, archive, or authorize a sprite.
 */
export function createSpriteTools(options: SpriteToolsOptions): Tool[] {
  const { manager, bubbles } = options

  const bubblePromoteTool: Tool = {
    definition: {
      name: 'bubble_promote',
      description: '把一个已完成或仍在运行的泡泡升格为持久化精灵，继承其上下文、宫殿与独立工作区。',
      parameters: {
        type: 'object',
        properties: {
          bubble_id: { type: 'string', description: '要升格的泡泡 ID。' },
          name: { type: 'string', description: '精灵的名字。' },
          role: { type: 'string', description: '一句话职责。' },
          system_prompt_overlay: {
            type: 'string',
            description: '精灵专属定位、工作风格与边界，会叠加到共享提示词底座。',
          },
          sprite_id: {
            type: 'string',
            description: '可选精灵 ID；省略时根据名字生成。',
          },
          provider: { type: 'string', description: '精灵默认模型 provider；留空继承主线。' },
          model: { type: 'string', description: '精灵默认模型；留空继承主线。' },
          thinking_effort: {
            type: 'string',
            description: '精灵默认思考档位（none/auto/minimal/low/medium/high/xhigh/max）。',
          },
          palaces: {
            type: 'array',
            description: '额外认领的记忆宫殿；会与原泡泡已挂宫殿合并。',
            items: { type: 'string' },
          },
          workspace_path: {
            type: 'string',
            description: '未继承泡泡独立工作区时使用的精灵工作目录。',
          },
          transfer_participant: {
            type: 'boolean',
            description: '是否把原泡泡绑定的 participant_id 写入精灵对外白名单，默认 false。',
          },
          transfer_workspace: {
            type: 'boolean',
            description: '是否继承原泡泡的独立工作区路径，默认 true。',
          },
        },
        required: ['bubble_id', 'name', 'role'],
      },
    },
    async execute(args) {
      const { bubble, handle } = await promoteBubbleToSprite({
        manager,
        bubbles,
        bubbleId: text(args['bubble_id']),
        name: text(args['name']),
        role: text(args['role']),
        systemPromptOverlay: text(args['system_prompt_overlay']),
        spriteId: text(args['sprite_id']),
        ...providerArguments(args),
        palaces: stringList(args['palaces']),
        workspacePath: workspaceArgument(args['workspace_path']),
        transferParticipant: args['transfer_participant'] === true,
        transferWorkspace: args['transfer_workspace'] !== false,
      })

      return tr('tool_result.sprite.promotion_success', {
        id: bubble.id,
        name: handle.manifest.name,
        sprite: spriteParticipantId(handle.manifest.id),
        workspace: handle.manifest.workspace_path,
      })
    },
  }

  const spriteCreateTool: Tool = {
    definition: {
      name: 'sprite_create',
      description: '直接孵化一个持久化精灵，跳过泡泡试用期。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '精灵的名字。' },
          role: { type: 'string', description: '一句话职责。' },
          system_prompt_overlay: {
            type: 'string',
            description: '精灵专属定位、工作风格与边界。',
          },
          sprite_id: { type: 'string', description: '可选精灵 ID；省略时根据名字生成。' },
          provider: { type: 'string', description: '精灵默认模型 provider；留空继承主线。' },
          model: { type: 'string', description: '精灵默认模型；留空继承主线。' },
          thinking_effort: {
            type: 'string',
            description: '精灵默认思考档位（none/auto/minimal/low/medium/high/xhigh/max）。',
          },
          palaces: {
            type: 'array',
            description: '精灵认领的记忆宫殿列表。',
            items: { type: 'string' },
          },
          workspace_path: { type: 'string', description: '精灵的工作目录。' },
          authorized_participants: {
            type: 'array',
            description: '允许精灵直接对话的外部 participant_id；支持 * 通配。',
            items: { type: 'string' },
          },
        },
        required: ['name'],
      },
    },
    async execute(args) {
      const authorizedParticipants = stringList(args['authorized_participants'])
      for (const participant of authorizedParticipants) {
        if (isHostControlParticipant(participant)) {
          throw new Error(tr('tool_result.sprite.authorize_control_forbidden', { participant }))
        }
      }
      const handle = manager.create({
        id: text(args['sprite_id']) || undefined,
        name: requireName(args),
        role: text(args['role']),
        systemPromptOverlay: text(args['system_prompt_overlay']) || undefined,
        ...providerArguments(args),
        palaces: stringList(args['palaces']),
        workspacePath: workspaceArgument(args['workspace_path']),
        authorizedParticipants,
      })
      return tr('tool_result.sprite.create_success', {
        name: handle.manifest.name,
        sprite: spriteParticipantId(handle.manifest.id),
        workspace: handle.manifest.workspace_path,
      })
    },
  }

  const spriteListTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'sprite_list',
      description: '列出所有精灵的身份、状态、模型、宫殿、对外白名单与升格来源。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      const manifests = manager.list()
      if (manifests.length === 0) return tr('tool_result.sprite.list_empty')
      const lines = [tr('tool_result.sprite.list_header', { count: manifests.length })]
      for (const manifest of manifests) {
        lines.push(
          tr('tool_result.sprite.list_line', {
            id: manifest.id,
            name: manifest.name,
            role: manifest.role || tr('tool_result.bubble.none'),
            status: spriteRuntimeStatus(manager, manifest),
            model:
              [manifest.provider, manifest.model].filter(Boolean).join('/') ||
              tr('tool_result.sprite.model_inherited'),
            palaces:
              manifest.palaces.length > 0
                ? manifest.palaces.join(', ')
                : tr('tool_result.bubble.none'),
            authorized:
              manifest.authorized_participants.length > 0
                ? manifest.authorized_participants.join(', ')
                : tr('tool_result.bubble.none'),
            promoted_from:
              manifest.promoted_from_bubble_id || tr('tool_result.sprite.not_promoted'),
          }),
        )
      }
      return lines.join('\n')
    },
  }

  const spriteArchiveTool: Tool = {
    definition: {
      name: 'sprite_archive',
      description: '归档精灵：停止其循环、取消其泡泡、落盘并释放运行态内存。',
      parameters: {
        type: 'object',
        properties: { sprite_id: { type: 'string', description: '精灵 ID。' } },
        required: ['sprite_id'],
      },
    },
    async execute(args) {
      const spriteId = text(args['sprite_id'])
      if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
      const manifest = manager.getManifest(spriteId)
      if (!manifest) throw new Error(tr('sprite.not_found', { id: spriteId }))
      if (manifest.status === 'archived') {
        return tr('tool_result.sprite.archive_already', { sprite: spriteParticipantId(spriteId) })
      }
      const archived = await manager.archive(spriteId)
      return tr('tool_result.sprite.archive_success', {
        name: archived.name,
        sprite: spriteParticipantId(archived.id),
      })
    },
  }

  const spriteUnarchiveTool: Tool = {
    definition: {
      name: 'sprite_unarchive',
      description: '重新唤醒已归档的精灵，恢复其独立运行时与记忆。',
      parameters: {
        type: 'object',
        properties: { sprite_id: { type: 'string', description: '精灵 ID。' } },
        required: ['sprite_id'],
      },
    },
    async execute(args) {
      const spriteId = text(args['sprite_id'])
      if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
      const manifest = manager.getManifest(spriteId)
      if (!manifest) throw new Error(tr('sprite.not_found', { id: spriteId }))
      const handle = manager.unarchive(spriteId)
      return tr('tool_result.sprite.unarchive_success', {
        name: handle.manifest.name,
        sprite: spriteParticipantId(handle.manifest.id),
      })
    },
  }

  const spriteAuthorizeTool: Tool = {
    definition: {
      name: 'sprite_authorize',
      description: '授予或撤销单个精灵对外部 participant_id 的直接通信权限；宿主控制地址永久禁止。',
      parameters: {
        type: 'object',
        properties: {
          sprite_id: { type: 'string', description: '精灵 ID。' },
          action: {
            type: 'string',
            enum: ['grant', 'revoke'],
            description: 'grant 添加白名单，revoke 移除白名单。',
          },
          participant_id: {
            type: 'string',
            description: '外部 participant_id；支持 * 通配，如 wecom:group:*。',
          },
        },
        required: ['sprite_id', 'action', 'participant_id'],
      },
    },
    async execute(args) {
      const spriteId = text(args['sprite_id'])
      if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
      const action = text(args['action'])
      if (action !== 'grant' && action !== 'revoke') {
        throw new Error(tr('tool_result.sprite.authorize_invalid_action', { action }))
      }
      const participant = text(args['participant_id'])
      if (!participant) throw new Error(tr('tool_result.sprite.participant_required'))
      if (isHostControlParticipant(participant)) {
        throw new Error(tr('tool_result.sprite.authorize_control_forbidden', { participant }))
      }
      const manifest = manager.getManifest(spriteId)
      if (!manifest) throw new Error(tr('sprite.not_found', { id: spriteId }))
      const current = manifest.authorized_participants
      const next =
        action === 'grant'
          ? uniqueStrings([...current, participant])
          : current.filter((item) => item !== participant)
      const updated = manager.updateAuthorizedParticipants(spriteId, next)
      return tr(
        action === 'grant'
          ? 'tool_result.sprite.authorize_granted'
          : 'tool_result.sprite.authorize_revoked',
        {
          sprite: spriteParticipantId(updated.id),
          participant,
          participants:
            updated.authorized_participants.length > 0
              ? updated.authorized_participants.join(', ')
              : tr('tool_result.bubble.none'),
        },
      )
    },
  }

  return [
    bubblePromoteTool,
    spriteCreateTool,
    spriteListTool,
    spriteArchiveTool,
    spriteUnarchiveTool,
    spriteAuthorizeTool,
  ]
}
