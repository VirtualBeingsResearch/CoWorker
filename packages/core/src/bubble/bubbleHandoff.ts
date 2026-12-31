import { tr } from '@coworker/i18n'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import type { Bubble } from './bubble.js'
import { getLogger } from '../logger.js'
import {
  bubbleParticipantId,
  parseBubbleParticipantId,
  parseInternalAddress,
  parseSpriteParticipantId,
} from '../sprite/spriteMessaging.js'
import type { CommunicateDispatchRequest } from '../tools/communicateTools.js'
import type { Tool } from '../tools/registry.js'

const log = getLogger('core.bubbleHandoff')

export const BUBBLE_MESSAGE_METADATA_KEY = 'bubble'
/**
 * The stream channel's own local-actor rule: a sub-address shape a descriptor
 * boolean cannot express, so it stays here even with live channel metadata.
 * Which channels are transparent by default is declared on their descriptors
 * (`defaultHandoffTransparency`) and resolved through `ChannelMetadataQuery`.
 */
export const DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES = [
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

/**
 * The placeholder text while a bubble handles the conversation. The user is
 * already looking at "thinking"; this says who is thinking, in the same message.
 */
export function formatHandoffProgressMessage(bubbleId: string, resumed = false): string {
  return tr(resumed ? 'handoff.progress_resumed' : 'handoff.progress_thinking', { id: bubbleId })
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
  /**
   * Names who handles the participant on a live "thinking" placeholder,
   * rewording it in place, or returns to the ordinary placeholder with `null`.
   * Resolves to `true` when a live placeholder was reworded.
   */
  setProgressHandler?(participantId: string, text: string | null): Promise<boolean>
}

/**
 * Decides whether a participant should see paired Bubble handoff notices and provenance.
 *
 * With live channel metadata the descriptors drive the default: a channel
 * advertising `defaultHandoffTransparency` matches its participants without any
 * glob table (external channels opt in by declaring it). User-configured glob
 * lists and the stream transports keep working on top.
 */
export class BubbleHandoffMatcher {
  private readonly participantPatterns: string[]
  private readonly streamTransports: Set<string>
  private readonly channelMeta: ChannelMetadataQuery | undefined
  private readonly useChannelDefaults: boolean

  constructor(
    options: {
      participantMatches?: string[]
      streamTransports?: string[]
      channelMeta?: ChannelMetadataQuery
      /**
       * Whether channel descriptor defaults (`defaultHandoffTransparency`)
       * apply. Defaults to `true`; pass `false` when the operator explicitly
       * overrode `bubble_handoff_transparency_participant_matches`.
       */
      useChannelDefaults?: boolean
    } = {},
  ) {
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
    this.channelMeta = options.channelMeta
    this.useChannelDefaults = options.useChannelDefaults ?? true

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
    // Descriptor-driven transparency for live channel participants unless
    // explicitly overridden by the operator's participant-match configuration.
    if (this.useChannelDefaults && this.channelMeta?.hasDefaultHandoffTransparency(participantId)) {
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
    if (bubble.handoff_transparency && bubble.participant_id && this.adapter) {
      // While the user is looking at a "thinking" placeholder, the takeover is
      // said in that same message: nothing extra is sent, and the placeholder
      // stays open until the bubble's reply overwrites it.
      const reworded = await this.setProgressHandler(
        bubble.participant_id,
        formatHandoffProgressMessage(bubble.id, resumed),
      )
      if (reworded) {
        bubble.handoff_notice_active = true
        return true
      }
    }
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
    // Whoever handles the conversation next gets the ordinary placeholder again.
    if (bubble.participant_id) await this.setProgressHandler(bubble.participant_id, null)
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

  private async setProgressHandler(participantId: string, text: string | null): Promise<boolean> {
    if (!this.adapter?.setProgressHandler) return false
    try {
      return await this.adapter.setProgressHandler(participantId, text)
    } catch (err) {
      log.warn(`placeholder reword failed participant=${participantId}:`, err)
      return false
    }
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
        actor: bubbleParticipantId(bubble.id),
      })
      return true
    } catch (err) {
      log.warn(`Bubble ${bubble.id} handoff-${phase} notice raised:`, err)
      return false
    }
  }
}

/** Internal destinations a bubble may reach through `communicate`. */
export interface BubbleCommunicateRouting {
  /** Address of the runtime that owns the bubble: `main`, `sprite:<id>`, or `bubble:<parent>`. */
  ownerAddress: string
  /** Delivers a report to the owning runtime; returns the tool text. */
  sendToOwner: (message: string, conversationId: string | null) => string
  /** Delivers an instruction to one of the bubble's descendants; returns the tool text. */
  sendToDescendant: (bubbleId: string, message: string) => string
  /** Whether `bubbleId` names a bubble of this bubble's own subtree. */
  isOwnDescendant: (bubbleId: string) => boolean
  /**
   * Communicate targets a subconscious mode bubble may additionally reach:
   * the owning runtime line (`main`) and, as the runtime grows them, vetted
   * per-owner internal service addresses. Only opened targets are delivered —
   * an opened target matching the owner goes through `sendToOwner`, any other
   * internal address is dispatched through the inherited main communicate
   * tool; everything unopened stays refused for mode bubbles.
   */
  allowedServiceAddresses?: readonly string[]
}

/**
 * Bubble-scoped `communicate`. The tool keeps the inherited definition byte
 * for byte, so a forked bubble still reuses the parent's prompt prefix cache;
 * only the execution is scoped. A bubble may report to the runtime that owns
 * it, instruct its own descendants, and, when it is bound to a participant,
 * reply to that participant and to nobody else. The bound reply keeps the
 * handoff transparency announcements and the reply provenance.
 */
export function createBubbleCommunicateTool(
  base: Tool,
  bubble: Bubble,
  routing: BubbleCommunicateRouting,
  adapter: HandoffCommunicateAdapter | null,
  notifier: BubbleHandoffNotifier,
): Tool {
  const allowedTargets = (): string =>
    tr('tool_result.communicate.bubble_allowed', {
      owner: routing.ownerAddress,
      participant: bubble.participant_id
        ? tr('tool_result.communicate.bubble_allowed_participant', {
            participant: bubble.participant_id,
          })
        : '',
    })

  return {
    get definition(): Tool['definition'] {
      return base.definition
    },
    prepareBatch(calls) {
      base.prepareBatch?.(calls)
    },
    async execute(args, context) {
      const participantId =
        typeof args['participant_id'] === 'string' ? args['participant_id'].trim() : ''
      const message = typeof args['message'] === 'string' ? args['message'] : ''
      const conversationId =
        typeof args['conversation_id'] === 'string' && args['conversation_id'].trim()
          ? args['conversation_id'].trim()
          : null
      if (!participantId) throw new Error(tr('tool_result.communicate.participant_required'))

      // A subconscious mode bubble keeps the wall between the silent thread
      // and its runtime: only targets the mode opened get through, everything
      // else answers with the wall text.
      const modeSealed = Boolean(bubble.mode)
      const opened = modeSealed
        ? (routing.allowedServiceAddresses ?? [])
        : ([] as readonly string[])
      // When the mode opened some targets, the wall names them so the model
      // can redirect; with nothing opened it falls back to the generic text.
      const wallMessage = (): string =>
        opened.length > 0
          ? tr('subconscious.intercept_communicate_opened', { targets: opened.join(', ') })
          : tr('subconscious.intercept_communicate')
      // A nested bubble reports to its parent while the parent is active.
      const parentAddress = bubble.parent_id ? bubbleParticipantId(bubble.parent_id) : null
      if (participantId === routing.ownerAddress || participantId === parentAddress) {
        if (modeSealed && !opened.includes(participantId)) {
          throw new Error(wallMessage())
        }
        return routing.sendToOwner(message, conversationId)
      }
      const descendantId = parseBubbleParticipantId(participantId)
      if (descendantId) {
        if (!routing.isOwnDescendant(descendantId)) {
          throw new Error(
            tr('tool_result.communicate.bubble_not_descendant', {
              participant: participantId,
              allowed: allowedTargets(),
            }),
          )
        }
        return routing.sendToDescendant(descendantId, message)
      }
      if (parseInternalAddress(participantId)) {
        if (opened.includes(participantId)) {
          // The mode opened this vetted internal address; the inherited main
          // communicate tool owns the per-owner dispatch.
          return base.execute(args, context)
        }
        if (!modeSealed && parseSpriteParticipantId(participantId)) {
          // A bubble may open a conversation with any sprite; its address
          // travels as provenance so the sprite knows whom it is talking to.
          return base.execute({ ...args, actor: bubbleParticipantId(bubble.id) }, context)
        }
        if (modeSealed) throw new Error(wallMessage())
        throw new Error(
          tr('tool_result.communicate.internal_forbidden', {
            participant: participantId,
            allowed: allowedTargets(),
          }),
        )
      }
      if (!bubble.participant_id || participantId !== bubble.participant_id) {
        if (modeSealed) throw new Error(wallMessage())
        throw new Error(
          tr('tool_result.communicate.bubble_external_forbidden', {
            participant: participantId,
            allowed: allowedTargets(),
          }),
        )
      }
      if (!adapter) {
        throw new Error(
          tr('tool_result.communicate.no_adapter', { participant: bubble.participant_id }),
        )
      }

      const extra = args['extra']
      const attachments = Array.isArray(args['attachments'])
        ? (args['attachments'] as Array<Record<string, unknown>>)
        : undefined
      const issues: string[] = []
      if (
        conversationId !== null &&
        bubble.conversation_id &&
        conversationId !== bubble.conversation_id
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
        throw new Error(
          tr('tool_result.communicate.bound_invalid', {
            issues: issues.map((i) => `- ${i}`).join('\n'),
            participant: bubble.participant_id,
            conversation: bubble.conversation_id
              ? tr('tool_result.communicate.bound_target_conversation', {
                  conversation: bubble.conversation_id,
                })
              : '',
          }),
        )
      }

      let outgoingMessage = message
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
        conversation_id: bubble.conversation_id || conversationId,
        message: outgoingMessage,
        attachments,
        ...(Object.keys(outgoingExtra).length > 0 ? { extra: outgoingExtra } : {}),
        actor: bubbleParticipantId(bubble.id),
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
