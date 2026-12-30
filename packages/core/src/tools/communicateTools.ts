import { tr } from '@coworker/i18n'
import { getLogger } from '@coworker/logging'
import { bubbleParticipantId, parseBubbleParticipantId } from '../sprite/spriteMessaging.js'
import type { Tool } from './registry.js'

const log = getLogger('core.communicate')

export interface CommunicateDispatchRequest {
  participant_id: string
  message: string
  conversation_id?: string | null
  attachments?: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
  /** Internal provenance for traffic logs (`main`, `sprite:<id>`, `bubble:<id>`); never sent over the channel. */
  actor?: string
  /** Optional display name paired with `actor` for traffic logs. */
  actor_name?: string
  /** Internal caller workspace root (main or per-sprite) for attachment sandboxing. */
  workspace_root?: string
}

export interface ConnectionSummary {
  participant_id: string
  channel: string
  kind?: string
  display_name?: string
  active: boolean
  last_sent_at?: string | null
  last_received_at?: string | null
}

export interface CommunicateDispatcher {
  send(request: CommunicateDispatchRequest): Promise<string>
  listConnections(): ConnectionSummary[] | Promise<ConnectionSummary[]>
}

export interface CommunicateDestinationRoute {
  readonly id: string
  /** Higher priority runs earlier (e.g. IM = 100, platform = 90). */
  readonly priority?: number
  /** Channel name used for `channel_access` policy checks; defaults to `id`. */
  readonly channel?: string
  matches(participantId: string): boolean
  send(actor: string, request: CommunicateDispatchRequest): Promise<string>
  listConnections(actor: string): Promise<ConnectionSummary[]> | ConnectionSummary[]
}

/**
 * Host-injected gate run before a destination route delivers. Throwing denies
 * the send. Route addresses otherwise bypass `channels.dispatch`, where the
 * channel access policy is enforced, so the host re-attaches that check here.
 */
export type CommunicatePolicyGate = (
  route: CommunicateDestinationRoute,
  request: CommunicateDispatchRequest,
) => Promise<void> | void

/**
 * Pluggable destination router for `communicate` and `list_connections`.
 * Plugins (such as IM and the future collaboration platform) register address
 * matchers here instead of hard-wiring branches into server bootstrap.
 */
export class CompositeCommunicateRouter {
  /** Original route kept by reference so class-instance routes keep their prototype methods. */
  private readonly routes: Array<{ route: CommunicateDestinationRoute; order: number }> = []
  private policyGate: CommunicatePolicyGate | null = null
  private nextOrder = 1

  /** Attaches the host's channel access policy for route addresses. */
  setPolicyGate(gate: CommunicatePolicyGate | null): void {
    this.policyGate = gate
  }

  registerDestination(route: CommunicateDestinationRoute): () => void {
    if (this.routes.some((existing) => existing.route.id === route.id)) {
      throw new Error(`Communicate destination "${route.id}" is already registered`)
    }
    const entry = { route, order: this.nextOrder++ }
    this.routes.push(entry)
    this.routes.sort(
      (a, b) => (b.route.priority ?? 0) - (a.route.priority ?? 0) || a.order - b.order,
    )

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = this.routes.findIndex((item) => item.order === entry.order)
      if (idx >= 0) this.routes.splice(idx, 1)
    }
  }

  match(participantId: string): CommunicateDestinationRoute | undefined {
    const trimmed = participantId.trim()
    return this.routes.find((entry) => entry.route.matches(trimmed))?.route
  }

  async send(actor: string, request: CommunicateDispatchRequest): Promise<string | null> {
    const matched = this.match(request.participant_id)
    if (!matched) return null
    if (this.policyGate) {
      await this.policyGate(matched, request)
    }
    return await matched.send(actor, request)
  }

  async listConnections(actor: string): Promise<ConnectionSummary[]> {
    const out: ConnectionSummary[] = []
    // One failing destination must not hide the others' connections.
    for (const { route } of [...this.routes]) {
      try {
        const items = await route.listConnections(actor)
        out.push(...items)
      } catch (error) {
        log.warn(`Communicate destination "${route.id}" listConnections failed:`, error)
      }
    }
    return out
  }
}

/**
 * Core CoWorker external communication tools (`communicate` and `list_connections`)
 * aligned with Python `src/coworker/tools/communicate_tool.py`:
 * - `message` is optional (supports attachment-only or `extra`-only control calls)
 * - Full `attachments` item schema (`type`, `filename`, `media_type`, `path`)
 * - `list_connections` grouped by channel with localized activity lines
 */
export function createCommunicateTools(dispatcher: CommunicateDispatcher): Tool[] {
  const communicateTool: Tool = {
    definition: {
      name: 'communicate',
      description: tr('tool_schema.description.communicate'),
      parameters: {
        type: 'object',
        properties: {
          participant_id: {
            type: 'string',
            description: tr('tool_schema.parameter.communicate.participant_id'),
          },
          message: { type: 'string', description: tr('tool_schema.parameter.communicate.message') },
          conversation_id: {
            type: 'string',
            description: tr('tool_schema.parameter.communicate.conversation_id'),
          },
          attachments: {
            type: 'array',
            description: tr('tool_schema.parameter.communicate.attachments'),
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  description: tr('tool_schema.parameter.communicate.attachments.item.type'),
                  enum: ['image', 'file'],
                },
                filename: {
                  type: 'string',
                  description: tr('tool_schema.parameter.communicate.attachments.item.filename'),
                },
                media_type: {
                  type: 'string',
                  description: tr('tool_schema.parameter.communicate.attachments.item.media_type'),
                },
                path: {
                  type: 'string',
                  description: tr('tool_schema.parameter.communicate.attachments.item.path'),
                },
              },
              required: ['path'],
            },
          },
          extra: {
            type: 'object',
            description: tr('tool_schema.parameter.communicate.extra'),
          },
        },
        required: ['participant_id'],
      },
    },
    async execute(args) {
      const participantId = String(args['participant_id'] ?? '').trim()
      if (!participantId) throw new Error(tr('tool_result.communicate.participant_required'))
      const message = typeof args['message'] === 'string' ? args['message'] : ''
      const conversationId =
        typeof args['conversation_id'] === 'string' && args['conversation_id'].trim()
          ? args['conversation_id']
          : null
      const attachments = Array.isArray(args['attachments'])
        ? (args['attachments'] as Array<Record<string, unknown>>)
        : undefined
      if (
        args['extra'] !== undefined &&
        (typeof args['extra'] !== 'object' ||
          args['extra'] === null ||
          Array.isArray(args['extra']))
      ) {
        throw new Error(tr('tool_result.communicate.extra_object'))
      }
      const extra =
        args['extra'] && typeof args['extra'] === 'object' && !Array.isArray(args['extra'])
          ? (args['extra'] as Record<string, unknown>)
          : undefined
      // A bubble-scoped wrapper passes its own address as `actor`; forward it
      // only when it really names a bubble, so internal deliveries (a sprite
      // seeing whom it is talking to) keep honest provenance and the main
      // line cannot claim another sender.
      const actorBubble =
        typeof args['actor'] === 'string' ? parseBubbleParticipantId(args['actor']) : null
      return dispatcher.send({
        participant_id: participantId,
        message,
        conversation_id: conversationId,
        attachments,
        extra,
        ...(actorBubble ? { actor: bubbleParticipantId(actorBubble) } : {}),
      })
    },
  }

  const listConnectionsTool: Tool = {
    definition: {
      name: 'list_connections',
      description: tr('tool_schema.description.list_connections'),
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
    async execute() {
      const infos = await dispatcher.listConnections()
      if (infos.length === 0) {
        return tr('tool_result.communicate.no_connections')
      }
      const byChannel = new Map<string, ConnectionSummary[]>()
      for (const info of infos) {
        const list = byChannel.get(info.channel) ?? []
        list.push(info)
        byChannel.set(info.channel, list)
      }
      const lines: string[] = []
      for (const channel of [...byChannel.keys()].sort()) {
        const items = [...(byChannel.get(channel) ?? [])].sort((a, b) =>
          a.participant_id.localeCompare(b.participant_id),
        )
        if (channel === 'im') {
          lines.push(...items.map((info) => `${info.participant_id} · ${info.display_name ?? ''}`))
          continue
        }
        lines.push(`${channel}:`)
        for (const info of items) {
          const activity = tr('tool_result.communicate.connection_activity', {
            sent: info.last_sent_at || tr('tool_result.communicate.connection_none'),
            received: info.last_received_at || tr('tool_result.communicate.connection_none'),
          })
          const displayName = info.display_name ? ` (${info.display_name})` : ''
          lines.push(
            tr('tool_result.communicate.connection_line', {
              participant: info.participant_id,
              activity,
              display_name: displayName,
            }),
          )
        }
      }
      return lines.join('\n')
    },
  }

  return [communicateTool, listConnectionsTool]
}
