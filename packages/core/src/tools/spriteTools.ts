import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Bubble, BubbleStore } from '../bubble/bubble.js'
import type { SpriteManifest } from '../sprite/sprite.js'
import { isHostControlParticipant, spriteParticipantId } from '../sprite/spriteMessaging.js'
import type {
  SpriteCreateOptions,
  SpriteHandle,
  SpriteManager,
  SpriteUpdatePatch,
} from '../sprite/spriteManager.js'
import { cleanupIncompleteToolCalls } from '../context/shortTerm.js'
import { BUBBLE_IDENTITY_PIN_ID } from '../bubble/bubbleLoop.js'
import type { Tool } from './registry.js'
import { describeSpriteConversation } from '../sprite/sprite.js'
import { getLogger } from '../logger.js'

const log = getLogger('core.spriteTools')

/** The one tool the main line uses for everything about sprites. */
export const SPRITE_TOOL_NAME = 'sprite'

/** The subset of `SpriteManager` the main-line sprite tools depend on. */
export type SpriteToolManager = Pick<
  SpriteManager,
  | 'create'
  | 'list'
  | 'getManifest'
  | 'getRuntime'
  | 'archive'
  | 'unarchive'
  | 'update'
  | 'updateAuthorizedParticipants'
  | 'transferParticipant'
  | 'releaseParticipant'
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
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'SpritePromotionError'
  }
}

export interface PromoteBubbleToSpriteOptions {
  manager: SpriteToolManager
  bubbles: BubbleStore
  bubbleId: string
  name: string
  /** What the name means, told to the sprite as part of its identity. */
  nameMeaning?: string
  role: string
  systemPromptOverlay?: string
  /** The sprite's own system prompt template; empty for the default layout. */
  promptTemplate?: string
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

function describeSprite(manager: SpriteToolManager, manifest: SpriteManifest): string {
  return tr('tool_result.sprite.list_line', {
    id: manifest.id,
    name: manifest.name,
    role: manifest.role || tr('tool_result.bubble.none'),
    status: spriteRuntimeStatus(manager, manifest),
    model:
      [manifest.provider, manifest.model].filter(Boolean).join('/') ||
      tr('tool_result.sprite.model_inherited'),
    palaces:
      manifest.palaces.length > 0 ? manifest.palaces.join(', ') : tr('tool_result.bubble.none'),
    authorized:
      manifest.authorized_participants.length > 0
        ? manifest.authorized_participants.join(', ')
        : tr('tool_result.bubble.none'),
    promoted_from: manifest.promoted_from_bubble_id || tr('tool_result.sprite.not_promoted'),
  })
}

/** The inherited context of a bubble, plus its result/partial-results summary. */
export function buildPromotionSeed(bubble: Bubble): WireMessage[] {
  const source =
    bubble.compressed_context && bubble.compressed_context.length > 0
      ? bubble.compressed_context
      : bubble.inner_messages.length > 0
        ? bubble.inner_messages
        : bubble.forked_context
  // A running bubble may have been captured between an assistant tool call and
  // its result; drop that dangling tail before seeding the sprite's memory.
  // The bubble's own identity ("[BUBBLE MODE] ... max N cycles") goes too,
  // whether the original system message or a copy a compression re-injected:
  // the sprite is no bubble, and gets its own identity.
  const seed = cleanupIncompleteToolCalls(source)
    .messages.filter((message) => message.pin_id !== BUBBLE_IDENTITY_PIN_ID)
    .map((message) => ({ ...message }))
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
 * Shared promotion path for the main-line `sprite(action='promote')` tool and
 * the admin `POST /bubbles/:bubble_id/promote` endpoint. It validates the
 * source bubble, creates the sprite, then links the bubble; a failed link
 * archives the new sprite so no orphan outlives the error.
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
      nameMeaning: text(options.nameMeaning) || undefined,
      role,
      systemPromptOverlay: text(options.systemPromptOverlay) || undefined,
      promptTemplate: text(options.promptTemplate) || undefined,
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
    // The cause keeps a refused name or template addressable by its code.
    throw new SpritePromotionError('invalid', err instanceof Error ? err.message : String(err), {
      cause: err,
    })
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
  if (transferParticipant.length > 0) {
    // A real handover: the participant's next message reaches the sprite, not
    // the main line. The participant was talking to the bubble, so it is told
    // who answers now rather than that the work ended.
    try {
      await options.manager.transferParticipant(
        handle.manifest.id,
        { participant_id: transferParticipant[0]!, conversation_id: bubble.conversation_id },
        { announce: true },
      )
      bubble.participant_transferred = true
    } catch (err) {
      // The promotion stands; only the handover of the conversation failed,
      // so the main line keeps answering the participant as before.
      log.warn(
        `handing ${transferParticipant[0]} over from bubble ${bubble.id} to its sprite failed:`,
        err,
      )
    }
  }
  return { bubble, handle }
}

/**
 * The sprite tool. One tool with an `action`, because a model picks better
 * among a few well-described tools than among six near-identical ones, and
 * every sprite change goes through the same checks either way.
 *
 * Only the main line gets it. It is absent from every bubble and sprite tool
 * table: a bubble or a sprite may not create, promote, archive, or authorize
 * a sprite.
 */
export function createSpriteTools(options: SpriteToolsOptions): Tool[] {
  const { manager, bubbles } = options

  const listSprites = (args: Record<string, unknown>): string => {
    const spriteId = text(args['sprite_id'])
    if (spriteId) {
      const manifest = manager.getManifest(spriteId)
      if (!manifest) throw new Error(tr('sprite.not_found', { id: spriteId }))
      return describeSprite(manager, manifest)
    }
    const manifests = manager.list()
    if (manifests.length === 0) return tr('tool_result.sprite.list_empty')
    const lines = [tr('tool_result.sprite.list_header', { count: manifests.length })]
    for (const manifest of manifests) lines.push(describeSprite(manager, manifest))
    return lines.join('\n')
  }

  const createSprite = (args: Record<string, unknown>): string => {
    const authorizedParticipants = stringList(args['authorized_participants'])
    for (const participant of authorizedParticipants) {
      if (isHostControlParticipant(participant)) {
        throw new Error(tr('tool_result.sprite.authorize_control_forbidden', { participant }))
      }
    }
    const handle = manager.create({
      id: text(args['sprite_id']) || undefined,
      name: requireName(args),
      nameMeaning: text(args['name_meaning']) || undefined,
      role: text(args['role']),
      systemPromptOverlay: text(args['system_prompt_overlay']) || undefined,
      promptTemplate: text(args['prompt_template']) || undefined,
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
  }

  const updateSprite = (args: Record<string, unknown>): string => {
    const spriteId = text(args['sprite_id'])
    if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
    const has = (key: string): boolean => args[key] !== undefined && args[key] !== null
    const patch: SpriteUpdatePatch = {}
    const fields: string[] = []
    if (has('name')) {
      patch.name = text(args['name'])
      fields.push(tr('tool_result.sprite.field_name'))
    }
    if (has('name_meaning')) {
      patch.nameMeaning = text(args['name_meaning'])
      fields.push(tr('tool_result.sprite.field_name_meaning'))
    }
    if (has('role')) {
      patch.role = text(args['role'])
      fields.push(tr('tool_result.sprite.field_role'))
    }
    if (has('system_prompt_overlay')) {
      patch.systemPromptOverlay = text(args['system_prompt_overlay'])
      fields.push(tr('tool_result.sprite.field_overlay'))
    }
    if (has('prompt_template')) {
      patch.promptTemplate = text(args['prompt_template'])
      fields.push(tr('tool_result.sprite.field_prompt_template'))
    }
    if (has('provider')) {
      patch.provider = text(args['provider'])
      fields.push(tr('tool_result.sprite.field_provider'))
    }
    if (has('model')) {
      patch.model = text(args['model'])
      fields.push(tr('tool_result.sprite.field_model'))
    }
    if (args['thinking_effort'] !== undefined) {
      const effort = text(args['thinking_effort'])
      patch.thinkingEffort = effort || null
      fields.push(tr('tool_result.sprite.field_thinking_effort'))
    }
    if (fields.length === 0) throw new Error(tr('tool_result.sprite.update_nothing'))
    const updated = manager.update(spriteId, patch)
    return tr('tool_result.sprite.update_success', {
      name: updated.name,
      sprite: spriteParticipantId(updated.id),
      fields: fields.join(', '),
    })
  }

  const archiveSprite = async (args: Record<string, unknown>): Promise<string> => {
    const spriteId = text(args['sprite_id'])
    if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
    const manifest = manager.getManifest(spriteId)
    if (!manifest) throw new Error(tr('sprite.not_found', { id: spriteId }))
    if (manifest.status === 'archived') {
      return tr('tool_result.sprite.archive_already', { sprite: spriteParticipantId(spriteId) })
    }
    // Conversations the sprite had taken over return to the main line.
    const released = manifest.bound_participants.map((binding) =>
      describeSpriteConversation(binding),
    )
    const archived = await manager.archive(spriteId)
    const message = tr('tool_result.sprite.archive_success', {
      name: archived.name,
      sprite: spriteParticipantId(archived.id),
    })
    if (released.length === 0) return message
    return `${message}\n${tr('tool_result.sprite.archive_released', {
      participants: released.join(', '),
    })}`
  }

  const transferConversation = async (args: Record<string, unknown>): Promise<string> => {
    const spriteId = text(args['sprite_id'])
    if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
    const participant = text(args['participant_id'])
    if (!participant) throw new Error(tr('tool_result.sprite.participant_required'))
    const conversation = text(args['conversation_id']) || null
    const updated = await manager.transferParticipant(
      spriteId,
      { participant_id: participant, conversation_id: conversation },
      { handoverNote: text(args['handover_note']) },
    )
    return tr('tool_result.sprite.transfer_success', {
      name: updated.name,
      sprite: spriteParticipantId(updated.id),
      conversation: describeSpriteConversation({
        participant_id: participant,
        conversation_id: conversation,
      }),
    })
  }

  const releaseConversation = async (args: Record<string, unknown>): Promise<string> => {
    const spriteId = text(args['sprite_id'])
    if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
    const participant = text(args['participant_id'])
    if (!participant) throw new Error(tr('tool_result.sprite.participant_required'))
    const updated = await manager.releaseParticipant(spriteId, {
      participant_id: participant,
      conversation_id: text(args['conversation_id']) || null,
    })
    return tr('tool_result.sprite.release_success', {
      name: updated.name,
      sprite: spriteParticipantId(updated.id),
      conversation: describeSpriteConversation({
        participant_id: participant,
        conversation_id: text(args['conversation_id']) || null,
      }),
    })
  }

  const unarchiveSprite = (args: Record<string, unknown>): string => {
    const spriteId = text(args['sprite_id'])
    if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
    const manifest = manager.getManifest(spriteId)
    if (!manifest) throw new Error(tr('sprite.not_found', { id: spriteId }))
    const handle = manager.unarchive(spriteId)
    return tr('tool_result.sprite.unarchive_success', {
      name: handle.manifest.name,
      sprite: spriteParticipantId(handle.manifest.id),
    })
  }

  const authorizeSprite = (args: Record<string, unknown>): string => {
    const spriteId = text(args['sprite_id'])
    if (!spriteId) throw new Error(tr('tool_result.sprite.sprite_id_required'))
    const permission = text(args['permission'])
    if (permission !== 'grant' && permission !== 'revoke') {
      throw new Error(tr('tool_result.sprite.authorize_invalid_action', { action: permission }))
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
      permission === 'grant'
        ? uniqueStrings([...current, participant])
        : current.filter((item) => item !== participant)
    const updated = manager.updateAuthorizedParticipants(spriteId, next)
    return tr(
      permission === 'grant'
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
  }

  const promote = async (args: Record<string, unknown>): Promise<string> => {
    const { bubble, handle } = await promoteBubbleToSprite({
      manager,
      bubbles,
      bubbleId: text(args['bubble_id']),
      name: text(args['name']),
      nameMeaning: text(args['name_meaning']),
      role: text(args['role']),
      systemPromptOverlay: text(args['system_prompt_overlay']),
      promptTemplate: text(args['prompt_template']),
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
  }

  const spriteTool: Tool = {
    definition: {
      name: SPRITE_TOOL_NAME,
      description:
        '管理精灵（长期驻留的独立搭档）：列出、创建、把泡泡升格、修改身份与提示词、归档、唤醒、授权对外通信。只有主线可以调用；精灵与泡泡不能管理精灵。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list',
              'create',
              'promote',
              'update',
              'archive',
              'unarchive',
              'authorize',
              'transfer',
              'release',
            ],
            description:
              'list 列出精灵；create 新建；promote 把一个泡泡升格为精灵并继承其上下文；update 修改名字、寓意、职责、提示词与模型（provider/model/thinking_effort 留空表示继承主线）；archive 归档；unarchive 唤醒；authorize 授予或撤销对外通信权限；transfer 把某个参与者的会话交给精灵直接处理；release 把会话收回主线。',
          },
          sprite_id: { type: 'string', description: '精灵 ID；list 时可只看这一个。' },
          bubble_id: { type: 'string', description: 'promote：要升格的泡泡 ID。' },
          name: {
            type: 'string',
            description:
              '给一个新生命体取的名字。像给真实生命取名一样郑重：结合它的职责与性格斟酌用字，不与现有精灵或你自己的名字重复，不用「助手」这类泛称。',
          },
          name_meaning: {
            type: 'string',
            description: '名字的寓意或由来，会写进精灵的身份认知；没有寓意时留空。',
          },
          role: { type: 'string', description: '一句话职责。' },
          system_prompt_overlay: {
            type: 'string',
            description: '精灵专属定位、工作风格与边界，放在它系统提示词的最前面。',
          },
          prompt_template: {
            type: 'string',
            description:
              '可选：精灵自己的系统提示词模板，每行一个 {{变量}}，可用 OVERLAY、IDENTITY、PARTNERSHIP、GUIDELINES、AUTHORIZATION、THINKING、ENVIRONMENT、LANGUAGE_POLICY、SKILLS、PALACES；必须包含 IDENTITY、GUIDELINES、LANGUAGE_POLICY。留空用默认布局。',
          },
          participant_id: {
            type: 'string',
            description:
              'authorize / transfer / release：外部 participant_id；authorize 支持 * 通配。',
          },
          conversation_id: {
            type: 'string',
            description:
              'transfer / release：只交接该参与者下的这一个会话；省略表示该参与者的全部会话。',
          },
          handover_note: {
            type: 'string',
            description:
              'transfer 可选：对方当前的问题与来龙去脉，会立刻转告精灵并唤醒它开始处理。',
          },
          permission: {
            type: 'string',
            enum: ['grant', 'revoke'],
            description: 'authorize：grant 加入白名单，revoke 移出白名单。',
          },
          authorized_participants: {
            type: 'array',
            description: 'create：允许精灵直接对话的外部 participant_id；支持 * 通配。',
            items: { type: 'string' },
          },
          provider: {
            type: 'string',
            description: 'create/update：精灵默认模型 provider；留空继承主线。',
          },
          model: { type: 'string', description: 'create/update：精灵默认模型；留空继承主线。' },
          thinking_effort: {
            type: 'string',
            description:
              'create/update：精灵默认思考档位（none/auto/minimal/low/medium/high/xhigh/max）；留空继承主线。',
          },
          palaces: {
            type: 'array',
            description: '精灵认领的记忆宫殿；promote 时与原泡泡已挂的宫殿合并。',
            items: { type: 'string' },
          },
          workspace_path: { type: 'string', description: '精灵的工作目录。' },
          transfer_participant: {
            type: 'boolean',
            description:
              'promote：把原泡泡正在处理的参与者会话真正交给精灵，之后对方的消息直接到达精灵；默认 false。',
          },
          transfer_workspace: {
            type: 'boolean',
            description: 'promote：是否继承原泡泡的独立工作区路径，默认 true。',
          },
        },
        required: ['action'],
      },
    },
    async execute(args) {
      switch (text(args['action'])) {
        case 'list':
          // Only `list` reads; it may share a turn with other read-only calls.
          return listSprites(args)
        case 'create':
          return createSprite(args)
        case 'promote':
          return promote(args)
        case 'update':
          return updateSprite(args)
        case 'archive':
          return archiveSprite(args)
        case 'transfer':
          return transferConversation(args)
        case 'release':
          return releaseConversation(args)
        case 'unarchive':
          return unarchiveSprite(args)
        case 'authorize':
          return authorizeSprite(args)
        default:
          throw new Error(tr('tool_result.sprite.unknown_action', { action: text(args['action']) }))
      }
    },
  }

  return [spriteTool]
}
