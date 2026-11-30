import { tr } from '@coworker/i18n'
import type { Bubble } from './bubble.js'
import { getLogger } from './logger.js'
import type { CommunicateDispatchRequest } from './tools/communicateTools.js'
import type { Tool } from './tools/registry.js'

const log = getLogger('core.bubbleHandoff')

export const BUBBLE_MESSAGE_METADATA_KEY = 'bubble'
export const DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES = [
  'wecom:*',
  'weixin:*',
  'tg:*',
  'coworker-desktop:*:local:*',
] as const
export const DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS = ['websocket', 'sse'] as const

const DESKTOP_PARTICIPANT_PREFIX = 'coworker-desktop:'
const SUPPORTED_STREAM_TRANSPORTS = new Set(['websocket', 'sse'])

function fnmatchRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const wildcarded = escaped.replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${wildcarded}$`, 's')
}

export function isDesktopParticipant(participantId: string): boolean {
  return participantId.startsWith(DESKTOP_PARTICIPANT_PREFIX)
}

export function bubbleReplyFallbackPrefix(participantId: string): string {
  return isDesktopParticipant(participantId) ? '' : tr('handoff.reply_prefix')
}

export function formatHandoffStartMessage(bubbleId: string, resumed = false): string {
  return tr(resumed ? 'handoff.resume' : 'handoff.start', { id: bubbleId })
}

export function formatHandoffEndMessage(bubbleId: string): string {
  return tr('handoff.end', { id: bubbleId })
}

export function bubbleHandoffMessageExtra(
  bubbleId: string,
  phase: 'start' | 'end',
  resumed = false,
): Record<string, unknown> {
  return {
    [BUBBLE_MESSAGE_METADATA_KEY]: {
      id: bubbleId,
      kind: 'handoff',
      phase,
      resumed,
    },
  }
}

export function bubbleReplyMessageExtra(bubbleId: string): Record<string, unknown> {
  return {
    [BUBBLE_MESSAGE_METADATA_KEY]: {
      id: bubbleId,
      kind: 'reply',
    },
  }
}

export interface HandoffCommunicateAdapter {
  send(request: CommunicateDispatchRequest): Promise<string>
  supportsMessageExtra?(participantId: string, extra?: Record<string, unknown>): boolean
}

/**
 * Decides whether a participant should see paired Bubble handoff notices and provenance.
 */
export class BubbleHandoffMatcher {
  private readonly participantPatterns: string[]
  private readonly streamTransports: Set<string>

  constructor(options: { participantMatches?: string[]; streamTransports?: string[] } = {}) {
    const rawPatterns = options.participantMatches ?? [
      ...DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES,
    ]
    const normalized: string[] = []
    for (const v of rawPatterns) {
      if (typeof v !== 'string') continue
      const pat = v.trim()
      if (pat && !normalized.includes(pat)) normalized.push(pat)
    }
    this.participantPatterns = normalized

    const rawTransports = options.streamTransports ?? [
      ...DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS,
    ]
    this.streamTransports = new Set(rawTransports.filter((t) => SUPPORTED_STREAM_TRANSPORTS.has(t)))
  }

  matches(participantId: string, options: { streamTransport?: string | null } = {}): boolean {
    if (!participantId) return false
    if (this.participantPatterns.some((pat) => fnmatchRegex(pat).test(participantId))) {
      return true
    }
    if (isDesktopParticipant(participantId)) return false
    return Boolean(options.streamTransport && this.streamTransports.has(options.streamTransport))
  }
}

export class BubbleHandoffNotifier {
  constructor(private readonly adapter: HandoffCommunicateAdapter | null) {}

  async announceStarted(bubble: Bubble, resumed = false): Promise<boolean> {
    if (bubble.handoff_notice_active) return true
    const announced = await this.announce(
      bubble,
      formatHandoffStartMessage(bubble.id, resumed),
      bubbleHandoffMessageExtra(bubble.id, 'start', resumed),
      'start',
    )
    if (announced) bubble.handoff_notice_active = true
    return announced
  }

  async announceFinished(bubble: Bubble): Promise<boolean> {
    if (!bubble.handoff_notice_active) return false
    const announced = await this.announce(
      bubble,
      formatHandoffEndMessage(bubble.id),
      bubbleHandoffMessageExtra(bubble.id, 'end'),
      'end',
    )
    if (announced) bubble.handoff_notice_active = false
    return announced
  }

  private async announce(
    bubble: Bubble,
    message: string,
    extra: Record<string, unknown>,
    phase: 'start' | 'end',
  ): Promise<boolean> {
    if (!bubble.handoff_transparency || !bubble.participant_id || !this.adapter) {
      return false
    }
    try {
      const supportsExtra =
        this.adapter.supportsMessageExtra?.(bubble.participant_id, extra) ?? false
      await this.adapter.send({
        participant_id: bubble.participant_id,
        conversation_id: bubble.conversation_id || null,
        message,
        ...(supportsExtra ? { extra } : {}),
      })
      return true
    } catch (err) {
      log.warn(`Bubble ${bubble.id} handoff-${phase} notice raised:`, err)
      return false
    }
  }
}

/**
 * Bubble-scoped `communicate` replacement enforcing fixed `participant_id` / `conversation_id`
 * binding and transparent handoff lifecycle announcements.
 */
export function createBubbleCommunicateTool(
  adapter: HandoffCommunicateAdapter,
  bubble: Bubble,
  notifier: BubbleHandoffNotifier,
): Tool {
  return {
    definition: {
      name: 'communicate',
      description:
        '向指定通信对象发送消息。participant_id 表示对象；conversation_id 表示同一对象下的某段会话。attachments 和 extra 的支持情况由目标信道决定。',
      parameters: {
        type: 'object',
        properties: {
          participant_id: { type: 'string', description: '接收方的 ID' },
          message: { type: 'string', description: '要发送的消息内容' },
          conversation_id: { type: 'string', description: '同一 participant_id 下的会话 ID。' },
          attachments: { type: 'array', description: '可选附件' },
          extra: { type: 'object', description: '低频信道扩展' },
        },
        required: ['participant_id'],
      },
    },
    async execute(args) {
      const participantId = args['participant_id']
      const conversationId = args['conversation_id']
      const extra = args['extra']
      const attachments = Array.isArray(args['attachments'])
        ? (args['attachments'] as Array<Record<string, unknown>>)
        : undefined
      const issues: string[] = []
      if (
        typeof participantId !== 'string' ||
        (participantId.trim() && participantId.trim() !== bubble.participant_id)
      ) {
        issues.push(tr('tool_result.communicate.bound_participant'))
      }
      if (
        conversationId !== undefined &&
        conversationId !== null &&
        (typeof conversationId !== 'string' ||
          (bubble.conversation_id &&
            conversationId.trim() &&
            conversationId.trim() !== bubble.conversation_id))
      ) {
        issues.push(tr('tool_result.communicate.bound_conversation'))
      }
      if (
        extra !== undefined &&
        (typeof extra !== 'object' || extra === null || Array.isArray(extra))
      ) {
        issues.push(tr('tool_result.communicate.extra_object'))
      }
      if (issues.length > 0) {
        const conversation = bubble.conversation_id
          ? tr('tool_result.communicate.bound_target_conversation', {
              conversation: bubble.conversation_id,
            })
          : ''
        throw new Error(
          tr('tool_result.communicate.bound_invalid', {
            issues: issues.map((i) => `- ${i}`).join('\n'),
            participant: bubble.participant_id,
            conversation,
          }),
        )
      }

      const requestedConversation =
        typeof conversationId === 'string' && conversationId.trim() ? conversationId.trim() : null
      let outgoingMessage = typeof args['message'] === 'string' ? args['message'] : ''
      const outgoingExtra: Record<string, unknown> =
        extra && typeof extra === 'object' && !Array.isArray(extra)
          ? { ...(extra as Record<string, unknown>) }
          : {}

      if (bubble.handoff_transparency) {
        const prefix = bubbleReplyFallbackPrefix(bubble.participant_id)
        if (prefix) {
          if (outgoingMessage && !outgoingMessage.startsWith(prefix)) {
            outgoingMessage = `${prefix}${outgoingMessage}`
          } else if (!outgoingMessage && attachments && attachments.length > 0) {
            outgoingMessage = tr('tool_result.communicate.attachment_fallback', { prefix })
          }
        }
        const provenance = bubbleReplyMessageExtra(bubble.id)
        if (adapter.supportsMessageExtra?.(bubble.participant_id, provenance)) {
          Object.assign(outgoingExtra, provenance)
        }
        await notifier.announceStarted(bubble, bubble.resume_count > 0)
      }

      return adapter.send({
        participant_id: bubble.participant_id,
        conversation_id: bubble.conversation_id || requestedConversation || null,
        message: outgoingMessage,
        attachments,
        ...(Object.keys(outgoingExtra).length > 0 ? { extra: outgoingExtra } : {}),
      })
    },
  }
}

/** Fixed client-tool target a bubble is bound to. */
export interface BubbleClientToolBinding {
  participant_id: string
  conversation_id: string
}

/**
 * Bubble-scoped `call_client_tool`. The tool itself stays the inherited one so
 * its schema and batching are unchanged; only its target is pinned: a bubble
 * bound to a participant may dispatch client functions for that
 * participant/conversation and for nothing else.
 */
export function createBubbleClientTool(base: Tool, bubble: Bubble): Tool {
  const binding: BubbleClientToolBinding = {
    participant_id: bubble.participant_id,
    conversation_id: bubble.conversation_id,
  }

  const bindingIssues = (args: Record<string, unknown>): string[] => {
    const issues: string[] = []
    const participantId = args['participant_id']
    if (typeof participantId !== 'string' || participantId.trim() !== binding.participant_id) {
      issues.push(
        tr('tool_result.client_tool.bound_participant', { participant: binding.participant_id }),
      )
    }
    const conversationId = args['conversation_id']
    if (
      binding.conversation_id &&
      conversationId !== undefined &&
      conversationId !== null &&
      (typeof conversationId !== 'string' ||
        (conversationId.trim() && conversationId.trim() !== binding.conversation_id))
    ) {
      issues.push(
        tr('tool_result.client_tool.bound_conversation', {
          conversation: binding.conversation_id,
        }),
      )
    }
    return issues
  }

  return {
    get definition(): Tool['definition'] {
      return base.definition
    },
    /**
     * Only announce the calls this wrapper will dispatch: an announced call
     * that is refused here would leave the client's HTTP turn waiting.
     */
    prepareBatch(calls) {
      base.prepareBatch?.(
        calls.filter(
          (call) =>
            call.name !== 'call_client_tool' || bindingIssues(call.arguments ?? {}).length === 0,
        ),
      )
    },
    async execute(args, ctx) {
      const issues = bindingIssues(args)
      if (issues.length > 0) {
        const conversation = binding.conversation_id
          ? tr('tool_result.client_tool.bound_target_conversation', {
              conversation: binding.conversation_id,
            })
          : ''
        throw new Error(
          tr('tool_result.client_tool.bound_invalid', {
            issues: issues.map((issue) => `- ${issue}`).join('\n'),
            participant: binding.participant_id,
            conversation,
          }),
        )
      }
      const dispatched: Record<string, unknown> = { ...args }
      const requestedConversation =
        typeof args['conversation_id'] === 'string' ? args['conversation_id'].trim() : ''
      // A bubble bound to a conversation always dispatches on that one, so the
      // inherited tool never has to guess between in-flight windows.
      if (binding.conversation_id && !requestedConversation) {
        dispatched['conversation_id'] = binding.conversation_id
      }
      return base.execute(dispatched, ctx)
    },
  }
}
