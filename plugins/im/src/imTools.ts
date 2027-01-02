import { randomUUID } from 'node:crypto'
import {
  isImAddress,
  parseImAddress,
  type ImAddress,
  type PeerDmPayload,
} from '@virtualbeings/im-proto/wire'
import type { ImAttachmentManifest } from '@virtualbeings/im-proto/node'
import type { RoomService, RoomView } from '@virtualbeings/im-proto/node'
import { RoomError, roomActions } from '@virtualbeings/im-proto/node'
import { tr } from '@coworker/i18n'
import { trIm } from './i18n.js'
import type { CommunicateDispatchRequest, ConnectionSummary } from '@coworker/core'
import { RootResolver, paginateText } from '@coworker/core'
import type { ImDiagnoseContext } from '@coworker/im-runtime'
import type { ImRuntime } from '@coworker/im-runtime'

const RESERVED_IM_PREFIX = /^(?:peer|node|room|room_dm|space|invite|im):/i
/** Bare `<node_id>:<actor>` missing the `peer:` prefix (e.g. legacy inbox headers). */
const BARE_IM_PEER = /^im_[A-Za-z0-9_-]{12}:[^\s]+$/
/** A Space's address without the host it is on. */
const BARE_SPACE = /^space:[^@\s]+$/i

function barePeerSuggestion(value: string): string | null {
  const trimmed = value.trim()
  if (!BARE_IM_PEER.test(trimmed)) return null
  const candidate = `peer:${trimmed}`
  return isImAddress(candidate) ? candidate : null
}
const DEFAULT_WAIT_MS = 2_000
const MAX_WAIT_MS = 60_000

type RoomResult = Record<string, unknown> & {
  status?: string
  error_code?: string
  error_detail?: string
}

export interface ImToolContext {
  /** Workspace belonging to the actor that invoked communicate. */
  workspaceRoot?: string
}

export interface ImActorContext {
  im: ImRuntime
  rooms?: RoomService
  diagnoseContext?: () => ImDiagnoseContext
}

/**
 * Metadata-only traffic event for the administration audit (`channel_traffic.jsonl`).
 * Never carries message content, attachment data, or credentials.
 */
export interface ImTrafficEvent {
  direction: 'inbound' | 'outbound'
  participant_id: string
  status: 'received' | 'sent' | 'failed'
  reason?: string
  /** Sending life for outbound records (`main`, `sprite:<id>`); inbound is attributed by the store. */
  actor?: string
}

export type ImTrafficRecorder = (event: ImTrafficEvent) => void

export interface ImToolServiceOptions {
  resolveContext(actor: string): ImActorContext | null
  mainActor?: string
  /** Optional metadata-only traffic recorder for the administration audit. */
  traffic?: ImTrafficRecorder
}

/** Shared IM dispatcher. Actor identity is supplied by the bound adapter. */
export class ImToolService {
  private readonly mainActor: string

  constructor(private readonly options: ImToolServiceOptions) {
    this.mainActor = options.mainActor ?? 'main'
  }

  /** Emits one traffic metadata event; recording must never break delivery. */
  private recordTraffic(event: ImTrafficEvent): void {
    if (!this.options.traffic) return
    try {
      this.options.traffic(event)
    } catch {
      // Traffic metadata must never break message delivery.
    }
  }

  /** True for valid addresses, reserved IM prefixes, and bare `<im_node>:<actor>` typos. */
  isDestination(value: string): boolean {
    return isImDestination(value)
  }

  async listConnections(actor: string): Promise<ConnectionSummary[]> {
    const context = this.options.resolveContext(actor)
    if (!context) return []
    const { im } = context
    const rooms = context.rooms ?? im.rooms
    const out: ConnectionSummary[] = []
    for (const peer of await im.peers.list()) {
      if (peer.enabled === false) continue
      const nodeId = peer.node_id
      const name = peer.display_name || nodeId
      const state = peer.online ? trIm('im.online') : trIm('im.offline')
      const actors = peer.actors?.length ? [...new Set(peer.actors)] : ['main']
      for (const peerActor of actors) {
        const participantId = `peer:${nodeId}:${peerActor}`
        if (!isImAddress(participantId)) continue
        const label = trIm('im.peer_summary', { name, state })
        out.push({
          participant_id: participantId,
          channel: 'im',
          kind: 'peer',
          display_name: label,
          compact_label: label,
          active: Boolean(peer.online),
          last_sent_at: null,
          last_received_at: null,
        })
      }
    }
    for (const view of rooms.list(actor)) {
      if (view.kind === 'space') {
        const recent = [...view.visible_rooms]
          .filter((child) => child.updated_at !== undefined)
          .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
          .slice(0, 3)
          .map((child) => child.name)
        const label = trIm('im.space_summary', {
          name: view.name,
          count: view.visible_rooms.length,
          recent: recent.length ? recent.join(', ') : tr('tool_result.communicate.connection_none'),
        })
        out.push({
          participant_id: `space:${view.room_id}@${view.host_node_id}`,
          channel: 'im',
          kind: 'space',
          display_name: label,
          compact_label: label,
          active: view.reachable,
          last_sent_at: null,
          last_received_at: null,
        })
      } else {
        const state = view.reachable ? trIm('im.reachable') : trIm('im.unreachable')
        const label = trIm('im.room_summary', {
          name: view.name,
          kind: view.kind,
          role: view.role,
          state,
        })
        out.push({
          participant_id: `room:${view.room_id}@${view.host_node_id}`,
          channel: 'im',
          kind: 'room',
          display_name: label,
          compact_label: label,
          active: view.reachable,
          last_sent_at: null,
          last_received_at: null,
        })
      }
    }
    return out
  }

  async send(
    actor: string,
    displayName: string,
    request: CommunicateDispatchRequest,
    boundContext?: ImToolContext,
  ): Promise<string> {
    const target = request.participant_id.trim()
    let address: ImAddress
    try {
      address = parseImAddress(this.ofThisNode(target, actor))
    } catch {
      const suggested = barePeerSuggestion(target)
      if (suggested) throw new Error(trIm('im.invalid_peer_prefix', { target, suggested }))
      throw new Error(trIm('im.invalid_address', { target }))
    }
    const context = this.options.resolveContext(actor)
    if (!context) throw new Error(trIm('im.unavailable'))
    // The path root comes from the caller's adapter binding, never from tool input.
    const workspaceRoot = boundContext?.workspaceRoot
    try {
      const result = await this.dispatch(
        context,
        actor,
        displayName,
        request,
        address,
        workspaceRoot,
      )
      this.recordTraffic({ direction: 'outbound', participant_id: target, status: 'sent', actor })
      return result
    } catch (err) {
      this.recordTraffic({
        direction: 'outbound',
        participant_id: target,
        status: 'failed',
        reason: 'delivery',
        actor,
      })
      throw err
    }
  }

  /**
   * A Space named without its host — `space:<id>`, the one address a Space is
   * asked by, for its governance as for everything else the platform keeps
   * beside it — is one this node hosts, and this node is asked.
   */
  private ofThisNode(target: string, actor: string): string {
    const here = this.options.resolveContext(actor)?.im.identity.node_id
    return here && BARE_SPACE.test(target) ? `${target}@${here}` : target
  }

  private async dispatch(
    context: ImActorContext,
    actor: string,
    displayName: string,
    request: CommunicateDispatchRequest,
    address: ImAddress,
    workspaceRoot?: string,
  ): Promise<string> {
    const { im } = context
    const rooms = context.rooms ?? im.rooms
    const extra = request.extra ?? {}
    const waitMs = this.waitTimeout(extra['wait_timeout_ms'], im.settings().wait_timeout_ms)
    if (address.kind === 'control') {
      if (actor !== this.mainActor) throw new Error(trIm('im.control_forbidden'))
      return this.control(im, rooms, actor, request, waitMs, context.diagnoseContext)
    }
    if (address.kind === 'invite') {
      const decision = extra['action']
      if (decision !== 'accept' && decision !== 'decline') {
        return this.help('invite', ['accept', 'decline'])
      }
      const result = await rooms.respondInvite(address.invite_id, actor, decision, waitMs)
      return this.roomResult(result, 'invite', waitMs)
    }
    if (address.kind === 'peer' || address.kind === 'node') {
      if (!im.identity.capabilities.participant) throw new Error(trIm('im.unavailable'))
      if (address.kind === 'node') return this.help('peer', [trIm('im.peer_address_help')])
      if (!request.message && !request.attachments?.length)
        throw new Error(trIm('im.dm_message_required'))
      return this.sendDm(
        im,
        actor,
        displayName,
        address.node_id,
        address.actor,
        request,
        waitMs,
        workspaceRoot,
      )
    }
    if (address.kind === 'room_dm') {
      const invalidAddress = () =>
        new Error(trIm('im.invalid_address', { target: request.participant_id }))
      const { room_id: roomId, host_node_id: hostNodeId } = address
      const localNodeId = im.identity.node_id
      let targetActor: string
      let targetNode = extra['target_node_id']
      if (targetNode !== undefined && typeof targetNode !== 'string') throw invalidAddress()
      const exact = 'participants' in address
      if (exact) {
        const [left, right] = address.participants
        const isCaller = (participant: typeof left) =>
          participant.node_id === localNodeId && participant.actor === actor
        if (isCaller(left) === isCaller(right)) throw invalidAddress()
        const other = isCaller(left) ? right : left
        if (targetNode !== undefined && targetNode !== other.node_id) throw invalidAddress()
        targetActor = other.actor
        targetNode = other.node_id
      } else {
        const [left, right] = address.actors
        if ((left === actor) === (right === actor)) throw invalidAddress()
        targetActor = left === actor ? right : left
      }

      const view = rooms.peek(roomId, hostNodeId, actor)
      const recipients = view?.members.filter(
        (member) =>
          member.actor === targetActor &&
          (targetNode === undefined || member.node_id === targetNode),
      )
      const to = recipients?.length === 1 ? recipients[0] : undefined
      if (
        !view?.allow_member_dm ||
        !view.members.some((member) => member.actor === actor && member.node_id === localNodeId) ||
        !to ||
        !(await rooms.authorizeMemberDm(
          roomId,
          localNodeId,
          to.node_id,
          actor,
          targetActor,
          hostNodeId,
        ))
      ) {
        throw invalidAddress()
      }
      if (!request.message && !request.attachments?.length)
        throw new Error(trIm('im.dm_message_required'))
      const peer = await im.peers.getExplicit(to.node_id)
      if (!peer && (await im.peers.get(to.node_id))?.enabled === false) throw invalidAddress()
      if (!peer || (peer.actors && !peer.actors.includes(targetActor))) {
        if (request.attachments?.length) {
          throw new Error(
            trIm('im.action_rejected', {
              code: 'unsupported_attachment',
              detail: request.participant_id,
            }),
          )
        }
        if (!request.message.trim()) throw new Error(trIm('im.dm_message_required'))
        try {
          await im.sendRoomDm(
            {
              room_id: roomId,
              host_node_id: hostNodeId,
              to_node_id: to.node_id,
              to_actor: targetActor,
            },
            actor,
            request.message,
          )
        } catch (error) {
          if (!(error instanceof RoomError)) throw error
          throw new Error(
            trIm('im.action_rejected', { code: error.code, detail: request.participant_id }),
            { cause: error },
          )
        }
        return trIm('im.dm_sent', { target: request.participant_id })
      }
      return this.sendDm(
        im,
        actor,
        displayName,
        to.node_id,
        targetActor,
        request,
        waitMs,
        workspaceRoot,
        { roomId, hostNodeId, exact },
      )
    }
    const roomId = address.kind === 'space' ? address.space_id : address.room_id
    const hostNodeId =
      address.kind === 'space'
        ? address.host_node_id
        : (address.host_node_id ?? im.identity.node_id)
    let view = rooms.peek(roomId, hostNodeId, actor)
    if (!view) throw new Error(trIm('im.invalid_address', { target: request.participant_id }))
    let readTimedOut = false
    if (!request.message && !request.attachments?.length && extra['remote'] === true) {
      const sync = await rooms.sync(roomId, hostNodeId, actor, waitMs)
      readTimedOut = sync.status === 'rejected' && sync.error_code === 'upstream_unreachable'
      view = rooms.peek(roomId, hostNodeId, actor) ?? view
    }
    if (extra['action'] === 'help') return this.roomHelp(view, extra)
    if (address.kind === 'space' && !extra['action']) return this.spaceSummary(view)
    if (extra['action']) {
      const result = await rooms.action(
        {
          room_id: roomId,
          host_node_id: hostNodeId,
          actor,
          action: String(extra['action']),
          params: this.actionParams(extra),
        },
        waitMs,
      )
      return this.roomResult(result, String(extra['action']), waitMs)
    }
    if (!request.message && !request.attachments?.length) {
      const cached = view.messages.slice(-10)
      if (!cached.length)
        return readTimedOut
          ? trIm('im.query_timeout', { timeout: `${waitMs}ms` })
          : this.roomHelp(view, {})
      const body = cached
        .map((message) => `[${message.seq}] ${message.speaker_name}: ${message.content}`)
        .join('\n')
      return paginateText(
        readTimedOut ? `${trIm('im.query_timeout', { timeout: `${waitMs}ms` })}\n${body}` : body,
      )
    }
    const attachments = await this.prepareAttachments(im, request.attachments, workspaceRoot, {
      roomId,
      hostNodeId,
      actor,
      maxBytes:
        (await rooms.roomUploadLimit(roomId, im.identity.node_id, actor)) ??
        view.max_attachment_bytes,
    })
    const result = await rooms.post(
      {
        room_id: roomId,
        host_node_id: hostNodeId,
        speaker_actor: actor,
        speaker_name: displayName,
        content: request.message,
        attachments,
        mentions: Array.isArray(extra['mentions'])
          ? extra['mentions'].filter((x): x is string => typeof x === 'string')
          : [],
        reply_to_id: typeof extra['reply_to_id'] === 'string' ? extra['reply_to_id'] : null,
        thread_root_id:
          typeof extra['thread_root_id'] === 'string' ? extra['thread_root_id'] : null,
        extra: {
          auto_generated: true,
          ...(extra['mention_all'] === true ? { mention_all: true } : {}),
        },
      },
      waitMs,
    )
    const text = this.roomResult(result, 'post', waitMs)
    if (result.status === 'accepted' || result.status === 'duplicate') {
      await this.uploadAttachments(im, attachments)
    }
    return text
  }

  private async sendDm(
    im: ImRuntime,
    actor: string,
    displayName: string,
    targetNodeId: string,
    targetActor: string,
    request: CommunicateDispatchRequest,
    waitMs: number,
    workspaceRoot?: string,
    roomScope?: { roomId: string; hostNodeId: string; exact: boolean },
  ): Promise<string> {
    const attachments = await this.prepareAttachments(im, request.attachments, workspaceRoot, {
      targetNodeId,
      roomId: roomScope?.roomId,
    })
    const payload: PeerDmPayload = {
      dm_id: randomUUID(),
      from_actor: actor,
      from_name: displayName,
      to_actor: targetActor,
      content: request.message,
      attachments,
      ...(roomScope
        ? {
            room_id: roomScope.roomId,
            host_node_id: roomScope.hostNodeId,
            ...(roomScope.exact ? { to_node_id: targetNodeId } : {}),
          }
        : {}),
      extra: { auto_generated: true },
    }
    const result = await im.sendEvent([targetNodeId], 'peer.dm', payload, 'chat', waitMs)
    await this.uploadAttachments(im, attachments)
    if (result.status === 'sent') {
      return trIm('im.dm_sent', { target: `peer:${targetNodeId}:${targetActor}` })
    }
    return trIm('im.dm_queued', { id: result.event_id, timeout: `${waitMs}ms` })
  }

  private async prepareAttachments(
    im: ImRuntime,
    items: Array<Record<string, unknown>> | undefined,
    workspaceRoot: string | undefined,
    target: {
      roomId?: string
      hostNodeId?: string
      targetNodeId?: string
      actor?: string
      maxBytes?: number
    },
  ): Promise<ImAttachmentManifest[]> {
    if (!items?.length) return []
    if (!workspaceRoot)
      throw new Error(
        tr('tool_result.file.path_outside', { path: String(items[0]?.['path'] ?? '') }),
      )
    const resolver = new RootResolver([workspaceRoot])
    const manifests = []
    for (const item of items) {
      const filePath = String(item['path'] ?? '').trim()
      if (!filePath) throw new Error(trIm('im.attachment_path_required'))
      const safePath = resolver.resolve(filePath)
      manifests.push(
        await im.attachments.prepareFile(safePath, {
          ...(typeof item['filename'] === 'string' ? { filename: item['filename'] } : {}),
          ...(typeof item['media_type'] === 'string' ? { mediaType: item['media_type'] } : {}),
          ...(target.roomId ? { roomId: target.roomId } : {}),
          ...(target.hostNodeId ? { hostNodeId: target.hostNodeId } : {}),
          ...(target.targetNodeId ? { targetNodeId: target.targetNodeId } : {}),
          ...(target.maxBytes !== undefined ? { maxBytes: target.maxBytes } : {}),
        }),
      )
    }
    return manifests
  }

  private async uploadAttachments(
    im: ImRuntime,
    attachments: ImAttachmentManifest[],
  ): Promise<void> {
    for (const manifest of attachments) await im.attachments.uploadToTarget(manifest)
  }

  private async control(
    im: ImRuntime,
    rooms: RoomService,
    actor: string,
    request: CommunicateDispatchRequest,
    _waitMs: number,
    diagnoseContext?: () => ImDiagnoseContext,
  ): Promise<string> {
    const extra = request.extra ?? {}
    const action = String(extra['action'] ?? '')
    if (!action || action === 'help') {
      return [
        trIm('im.help_control'),
        'node.status, peers.list, peer.card, peer.diagnose, relay.set, room.create, space.create',
      ].join('\n')
    }
    if (action === 'node.status') {
      const diagnosis = await im.diagnose(diagnoseContext?.())
      return paginateText(
        JSON.stringify(
          {
            node: diagnosis.node,
            peer_count: diagnosis.peers.length,
            issues: diagnosis.issues,
          },
          null,
          2,
        ),
      )
    }
    if (action === 'peers.list') {
      const diagnosis = await im.diagnose(diagnoseContext?.())
      return paginateText(
        JSON.stringify(
          diagnosis.peers.map((peer) => ({
            node_id: peer.node_id,
            name: peer.name,
            online: peer.online,
            enabled: peer.enabled,
            paired: peer.paired,
            ...(peer.pairing_state ? { pairing_state: peer.pairing_state } : {}),
            transport_mode: peer.transport_mode,
            reverse_connected: peer.reverse_connected,
            outbound_endpoint_missing: peer.outbound_endpoint_missing,
          })),
          null,
          2,
        ),
      )
    }
    if (action === 'peer.diagnose') {
      const nodeId = String(extra['node_id'] ?? '')
      const diagnosis = await im.diagnose(diagnoseContext?.())
      const peer = diagnosis.peers.find((entry) => entry.node_id === nodeId)
      if (!peer) throw new Error(trIm('im.peer_not_found', { node_id: nodeId }))
      return paginateText(JSON.stringify(peer, null, 2))
    }
    if (action === 'peer.card') {
      const nodeId = String(extra['node_id'] ?? '')
      const peer = await im.peers.get(nodeId)
      if (!peer) throw new Error(trIm('im.peer_not_found', { node_id: nodeId }))
      return paginateText(JSON.stringify(peer, null, 2))
    }
    if (action === 'relay.set') {
      const enabled = extra['enabled'] === true
      await im.setAgentRelay(enabled, actor)
      return enabled ? trIm('im.relay_enabled') : trIm('im.relay_disabled')
    }
    if (action === 'room.create' || action === 'space.create') {
      const name = String(extra['name'] ?? '').trim()
      if (!name) throw new Error(trIm('im.room_name_required'))
      const kind = action === 'space.create' ? 'space' : String(extra['kind'] ?? 'group')
      const view = await rooms.create({ kind: kind as RoomView['kind'], name, actor })
      return trIm('im.action_ack', {
        action,
        channel_id: `room:${view.room_id}@${view.host_node_id}`,
        detail: view.name,
      })
    }
    return this.help('control', [
      'node.status',
      'peers.list',
      'peer.card',
      'peer.diagnose',
      'relay.set',
      'room.create',
      'space.create',
    ])
  }

  private roomHelp(view: RoomView, extra: Record<string, unknown>): string {
    const actions = roomActions(view)
    const offset = Math.max(0, Number(extra['offset']) || 0)
    const limit = Math.max(0, Math.min(10_000, Number(extra['limit']) || 0))
    return paginateText(
      `${trIm(view.kind === 'space' ? 'im.help_space' : 'im.help_room')}\n${actions.join('\n')}`,
      offset,
      limit || undefined,
    )
  }

  private spaceSummary(view: RoomView): string {
    const recent = [...view.visible_rooms]
      .filter((child) => child.updated_at !== undefined)
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
      .slice(0, 3)
      .map((child) => child.name)
    return trIm('im.space_summary', {
      name: view.name,
      count: view.visible_rooms.length,
      recent: recent.join(', ') || tr('tool_result.communicate.connection_none'),
    })
  }

  private actionParams(extra: Record<string, unknown>): Record<string, unknown> {
    const params = { ...extra }
    delete params['action']
    delete params['wait_timeout_ms']
    delete params['offset']
    delete params['limit']
    return params
  }

  private waitTimeout(value: unknown, configured: number): number {
    if (value === undefined) return Number.isFinite(configured) ? configured : DEFAULT_WAIT_MS
    const timeout = Number(value)
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > MAX_WAIT_MS)
      throw new Error(trIm('im.invalid_timeout'))
    return Math.trunc(timeout)
  }

  private roomResult(result: RoomResult, action: string, timeout: number): string {
    if (result.status === 'rejected') {
      if (
        result.error_code === 'upstream_unreachable' &&
        result['cached'] &&
        typeof result['cached'] === 'object'
      ) {
        return paginateText(
          `${trIm('im.query_timeout', { timeout: `${timeout}ms` })}\n${JSON.stringify(result['cached'], null, 2)}`,
        )
      }
      return trIm('im.action_rejected', {
        code: result.error_code ?? 'upstream_unreachable',
        detail: result.error_detail ?? '',
      })
    }
    if (result.status === 'pending' || result.status === 'pending_join') {
      return trIm(action === 'post' ? 'im.post_queued' : 'im.action_queued', {
        timeout: `${timeout}ms`,
        id: String(result.client_msg_id ?? result.action_id ?? result.invite_id ?? ''),
      })
    }
    if (action === 'post' && (result.status === 'accepted' || result.status === 'duplicate')) {
      return trIm('im.post_ack', {
        channel_id: `room:${String(result.room_id ?? '')}@${String(result.host_node_id ?? '')}`,
        seq: String(result.seq ?? ''),
      })
    }
    if (result.status === 'pending_join' || action === 'invite') {
      return trIm('im.invite_queued', {
        timeout: `${timeout}ms`,
        id: String(result.invite_id ?? ''),
        expires_local: String(result.expires_at ?? ''),
      })
    }
    return trIm('im.action_ack', {
      action,
      channel_id: String(result.room_id ?? ''),
      detail: result.status ?? 'accepted',
    })
  }

  private help(title: string, lines: string[]): string {
    return paginateText(`${trIm(`im.help_${title}`)}\n${lines.join('\n')}`)
  }
}

export function isImDestination(value: string): boolean {
  const trimmed = value.trim()
  return (
    RESERVED_IM_PREFIX.test(trimmed) || isImAddress(trimmed) || barePeerSuggestion(trimmed) !== null
  )
}

export function createImToolService(options: ImToolServiceOptions): ImToolService {
  return new ImToolService(options)
}
