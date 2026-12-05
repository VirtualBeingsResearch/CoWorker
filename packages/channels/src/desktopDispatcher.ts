import { getLogger, tr } from '@coworker/core'
import type { DetailStore } from './detailStore.js'
import { WORKBENCH_PROTOCOL_VERSION } from './workbenchProtocol.js'

const log = getLogger('channels.desktopDispatcher')

const DETAIL_LIMIT = 240
const FOLD_THRESHOLD = 600
/** Command results carry project/conversation lists and summaries; fold later than prompts. */
const COMMAND_RESULT_FOLD_THRESHOLD = 4_000
const FOLD_HEAD_CHARS = 400

export interface DesktopEnvelope {
  protocol_version?: number | null
  message_id?: string | null
  request_id?: string | null
  conversation_id?: string | null
  created_at?: string | null
  type: string
  payload?: Record<string, unknown> | null
}

export interface DesktopCommandResultEvent {
  request_id: string
  participant_id: string
  conversation_id?: string | null
  ok: boolean
  payload: Record<string, unknown>
  rendered: string
}

export interface DesktopDispatcherOptions {
  onCommandResult?: (event: DesktopCommandResultEvent) => boolean
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/** Fields an approval/user-input reply may use to identify the request. */
const APPROVAL_ID_FIELDS = new Set([
  'request_id',
  'server_request_id',
  'approval_id',
  'user_input_request_id',
])

/** Payload keys that never make a successful command result substantive. */
const ACK_FIELDS = new Set(['ok', 'request_id', 'decision', 'answered'])

function firstNonEmptyText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return null
}

function booleanText(value: unknown): string {
  return value === true ? 'true' : 'false'
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function truncateText(value: string): string {
  if (value.length <= DETAIL_LIMIT) return value
  return `${value.slice(0, DETAIL_LIMIT - 1)}…`
}

function headLines(text: string, limit: number): string {
  const kept: string[] = []
  let total = 0
  for (const line of text.split('\n')) {
    const addition = line.length + 1
    if (total + addition > limit) {
      const remaining = limit - total
      if (remaining > 1) {
        kept.push(`${line.slice(0, remaining - 1).trimEnd()}…`)
      }
      break
    }
    kept.push(line)
    total += addition
  }
  return kept.join('\n')
}

function detailKey(envelope: DesktopEnvelope): string {
  return envelope.request_id || envelope.message_id || 'desktop-detail'
}

function jsonExtra(fields: Record<string, unknown>): string {
  return JSON.stringify({ operation: 'resolve_request', ...fields })
}

function extractQuestions(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  for (const container of [payload['input'], payload['params'], payload]) {
    if (container && typeof container === 'object' && !Array.isArray(container)) {
      const rawQuestions = (container as Record<string, unknown>)['questions']
      if (Array.isArray(rawQuestions)) {
        return rawQuestions.filter((q): q is Record<string, unknown> =>
          Boolean(q && typeof q === 'object' && !Array.isArray(q)),
        )
      }
    }
  }
  return []
}

function renderQuestionLines(
  questions: Array<Record<string, unknown>>,
  withDescriptions: boolean,
): string[] {
  const lines: string[] = []
  questions.forEach((question, index) => {
    const questionText =
      (typeof question['question'] === 'string' && question['question']) ||
      tr('channel.desktop.no_question')
    lines.push(`${index + 1}. ${questionText}`)
    const options = question['options']
    if (Array.isArray(options)) {
      for (const option of options) {
        if (!option || typeof option !== 'object' || Array.isArray(option)) continue
        const rec = option as Record<string, unknown>
        const label = String(rec['label'] ?? '')
        if (withDescriptions) {
          const desc = String(rec['description'] ?? '')
          const rendered = tr('channel.desktop.option', { label, description: desc })
          lines.push(rendered.replace(/[:：]+$/, ''))
        } else {
          lines.push(`   - ${label}`)
        }
      }
    }
  })
  return lines
}

/**
 * Validate an untrusted raw wire object as a `DesktopEnvelope`.
 * Returns `null` when malformed so invalid frames never leak into the agent inbox.
 */
export function parseDesktopEnvelope(raw: unknown): DesktopEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['type'] !== 'string' || !rec['type']) return null
  let protocolVersion: number | null | undefined
  if (rec['protocol_version'] === null || rec['protocol_version'] === undefined) {
    protocolVersion = rec['protocol_version']
  } else if (
    typeof rec['protocol_version'] === 'number' &&
    Number.isInteger(rec['protocol_version'])
  ) {
    protocolVersion = rec['protocol_version']
  } else {
    return null
  }
  let payload: Record<string, unknown> | null | undefined
  if (rec['payload'] === null || rec['payload'] === undefined) {
    payload = rec['payload']
  } else if (typeof rec['payload'] === 'object' && !Array.isArray(rec['payload'])) {
    payload = rec['payload'] as Record<string, unknown>
  } else {
    return null
  }
  const strOrNull = (k: string): string | null | undefined => {
    const v = rec[k]
    if (v === null || v === undefined) return v
    return typeof v === 'string' ? v : null
  }
  return {
    protocol_version: protocolVersion,
    message_id: strOrNull('message_id'),
    request_id: strOrNull('request_id'),
    conversation_id: strOrNull('conversation_id'),
    created_at: strOrNull('created_at'),
    type: rec['type'],
    payload,
  }
}

interface CommandRenderResult {
  rendered: string
  substantive: boolean
}

/**
 * Route CoWorker Workbench wire envelopes to concise agent-visible text or
 * `null` to consume silently.
 *
 * `desktop.command.result` is additionally reported through `onCommandResult`
 * so a synchronous `communicate` call can return the result inline instead of
 * waiting for the inbox.
 */
export class DesktopDispatcher {
  constructor(
    private readonly details: DetailStore,
    private readonly options: DesktopDispatcherOptions = {},
  ) {}

  get detailStore(): DetailStore {
    return this.details
  }

  route(envelope: DesktopEnvelope, participantId: string): string | null {
    if (
      envelope.protocol_version !== undefined &&
      envelope.protocol_version !== null &&
      envelope.protocol_version !== WORKBENCH_PROTOCOL_VERSION
    ) {
      log.warn('Ignored unsupported CoWorker Desktop protocol envelope')
      return null
    }

    const eventType = envelope.type
    const payload = envelope.payload ?? {}

    if (eventType === 'desktop.command.result') {
      return this.renderCommandResult(envelope, participantId)
    }
    if (eventType === 'desktop.server_request.resolved') {
      return null
    }
    if (eventType === 'desktop.error') {
      return this.renderError(envelope, tr('channel.desktop.reported_error'), FOLD_THRESHOLD)
    }
    if (eventType === 'desktop.approval.requested') {
      return this.renderApproval(envelope, participantId)
    }
    if (eventType === 'desktop.user_input.requested') {
      return this.renderUserInput(envelope, participantId)
    }
    if (eventType === 'desktop.thread.event') {
      const msg = payload['message']
      if (typeof msg === 'string') {
        const body =
          payload['auto_reply'] === true
            ? `${tr('channel.desktop.auto_reply_prefix')}\n${msg}`
            : msg
        return this.maybeFold(body, detailKey(envelope), FOLD_THRESHOLD)
      }
      return ''
    }
    log.warn('Ignored unrecognized CoWorker Workbench event type', {
      type: eventType,
      participant_id: participantId,
    })
    return null
  }

  private maybeFold(text: string, key: string, threshold: number): string {
    if (text.length <= threshold) return text
    const filePath = this.details.writeDetail(key, text)
    const head = headLines(text, FOLD_HEAD_CHARS)
    return `${head}\n${tr('channel.desktop.folded', { path: filePath })}`
  }

  private renderError(envelope: DesktopEnvelope, fallback: string, threshold: number): string {
    const payload = envelope.payload ?? {}
    const message = String(payload['message'] || payload['error'] || payload['reason'] || fallback)
    const context = this.contextLine(envelope)
    const text = tr('channel.desktop.error', { context, message })
    return this.maybeFold(text, detailKey(envelope), threshold)
  }

  /**
   * Render one `desktop.command.result` and hand it to the synchronous RPC
   * waiter when one is registered for this request.
   */
  private renderCommandResult(envelope: DesktopEnvelope, participantId: string): string | null {
    const payload = envelope.payload ?? {}
    const requestId = firstNonEmptyText(payload['request_id'], envelope.request_id)
    const ok = payload['ok'] === true
    let rendered: string
    let substantive = false
    if (!ok) {
      rendered = this.renderError(envelope, tr('channel.desktop.command_rejected'), FOLD_THRESHOLD)
    } else {
      const result = this.renderCommandSuccess(payload, requestId)
      rendered = result.rendered
      substantive = result.substantive
      if (substantive) {
        rendered = this.maybeFold(rendered, detailKey(envelope), COMMAND_RESULT_FOLD_THRESHOLD)
      }
    }

    const consumed =
      this.options.onCommandResult?.({
        request_id: requestId,
        participant_id: participantId,
        conversation_id: envelope.conversation_id ?? null,
        ok,
        payload,
        rendered,
      }) ?? false
    if (consumed) return null
    if (!ok) return rendered
    if (!substantive) return null
    return tr('channel.desktop.command_async_result', {
      request_id: requestId || 'unknown',
      content: rendered,
    })
  }

  private renderCommandSuccess(
    payload: Record<string, unknown>,
    requestId: string,
  ): CommandRenderResult {
    const projects = payload['projects']
    if (Array.isArray(projects)) {
      return { rendered: this.renderProjects(projects), substantive: true }
    }
    const conversations = payload['conversations']
    if (Array.isArray(conversations)) {
      return {
        rendered: this.renderConversations(conversations, payload['total']),
        substantive: true,
      }
    }
    const messages = payload['messages']
    if (Array.isArray(messages)) {
      return { rendered: this.renderConversationRead(payload, messages), substantive: true }
    }
    const capabilities = asRecord(payload['capabilities'])
    if (capabilities) {
      return { rendered: this.renderCapabilities(capabilities), substantive: true }
    }
    if (typeof payload['session_id'] === 'string' && payload['session_id']) {
      const sessionRendered = this.renderLocalAgent(payload)
      if (sessionRendered !== null) {
        return { rendered: sessionRendered, substantive: true }
      }
    }
    if (payload['status'] !== undefined) {
      return { rendered: this.renderStatus(payload['status']), substantive: true }
    }

    const extraKeys = Object.keys(payload).filter((key) => !ACK_FIELDS.has(key))
    if (extraKeys.length > 0) {
      const result: Record<string, unknown> = {}
      for (const key of extraKeys) result[key] = payload[key]
      return { rendered: JSON.stringify(result, null, 2), substantive: true }
    }

    const decision = firstNonEmptyText(payload['decision'])
    if (decision) {
      return {
        rendered: tr('channel.desktop.command_resolved', {
          request_id: requestId || 'unknown',
          summary: `decision=${decision}`,
        }),
        substantive: false,
      }
    }
    if (payload['answered'] === true) {
      return {
        rendered: tr('channel.desktop.command_resolved', {
          request_id: requestId || 'unknown',
          summary: 'answered',
        }),
        substantive: false,
      }
    }
    return {
      rendered: tr('channel.desktop.command_ok', { request_id: requestId || 'unknown' }),
      substantive: false,
    }
  }

  private renderProjects(projects: unknown[]): string {
    const items = projects.filter((item): item is Record<string, unknown> =>
      Boolean(asRecord(item)),
    )
    if (items.length === 0) return tr('channel.desktop.projects_empty')
    const lines: string[] = [tr('channel.desktop.projects_header', { count: items.length })]
    for (const project of items) {
      const projectId = firstNonEmptyText(project['project_id'], 'unknown')
      const name = firstNonEmptyText(project['name'], projectId)
      const rawPath = firstNonEmptyText(project['path'])
      const pathNote =
        rawPath && normalizePath(rawPath) !== normalizePath(projectId)
          ? tr('channel.desktop.project_item_path', { path: rawPath })
          : ''
      const conversationCount = numeric(project['conversation_count']) ?? 0
      const liveCount = numeric(project['live_count']) ?? 0
      const updatedAt = firstNonEmptyText(project['latest_updated_at'])
      const updated = updatedAt
        ? tr('channel.desktop.project_item_updated', { updated_at: updatedAt })
        : ''
      lines.push(
        tr('channel.desktop.project_item', {
          name,
          project_id: projectId,
          path: pathNote,
          conversation_count: String(conversationCount),
          live_count: String(liveCount),
          updated,
        }),
      )
    }
    return lines.join('\n')
  }

  private renderConversations(conversations: unknown[], totalValue: unknown): string {
    const items = conversations.filter((item): item is Record<string, unknown> =>
      Boolean(asRecord(item)),
    )
    const total = numeric(totalValue) ?? items.length
    if (items.length === 0) return tr('channel.desktop.conversations_empty')
    const lines: string[] = [
      tr('channel.desktop.conversations_header', { shown: items.length, total }),
    ]
    for (const conversation of items) {
      const conversationId = firstNonEmptyText(conversation['conversation_id'], 'unknown')
      const title = firstNonEmptyText(conversation['title'], conversationId)
      const projectId = firstNonEmptyText(conversation['project_id'])
      const projectNote = projectId
        ? tr('channel.desktop.conversation_item_project', { project_id: projectId })
        : ''
      const rawPath = firstNonEmptyText(conversation['path'])
      const pathNote = rawPath
        ? tr('channel.desktop.conversation_item_path', { path: rawPath })
        : ''
      const mode = firstNonEmptyText(conversation['mode'])
      const modeNote = mode ? tr('channel.desktop.conversation_item_mode', { mode }) : ''
      const liveNote = conversation['live'] === true ? tr('channel.desktop.conversation_live') : ''
      const updatedAt = firstNonEmptyText(conversation['updated_at'])
      const updatedNote = updatedAt
        ? tr('channel.desktop.conversation_item_updated', { updated_at: updatedAt })
        : ''
      lines.push(
        tr('channel.desktop.conversation_item', {
          conversation_id: conversationId,
          title,
          project: projectNote,
          path: pathNote,
          mode: modeNote,
          live: liveNote,
          updated: updatedNote,
        }),
      )
    }
    return lines.join('\n')
  }

  private renderConversationRead(payload: Record<string, unknown>, messages: unknown[]): string {
    const conversationId = firstNonEmptyText(payload['conversation_id'], 'unknown')
    const title = firstNonEmptyText(payload['title'], conversationId)
    const projectId = firstNonEmptyText(payload['project_id'], 'unknown')
    const rawPath = firstNonEmptyText(payload['path'])
    const pathNote = rawPath ? tr('channel.desktop.conversation_read_path', { path: rawPath }) : ''
    const mode = firstNonEmptyText(payload['mode'], 'default')
    const liveNote = payload['live'] === true ? tr('channel.desktop.conversation_live') : ''
    const messageCount = numeric(payload['message_count']) ?? messages.length
    const lines: string[] = [
      tr('channel.desktop.conversation_read_header', { conversation_id: conversationId, title }),
      tr('channel.desktop.conversation_read_meta', {
        project_id: projectId,
        path: pathNote,
        mode,
        live: liveNote,
        message_count: String(messageCount),
      }),
    ]
    const items = messages.filter((item): item is Record<string, unknown> =>
      Boolean(asRecord(item)),
    )
    if (items.length === 0) {
      lines.push(tr('channel.desktop.conversation_read_empty'))
      return lines.join('\n')
    }
    for (const message of items) {
      const role = firstNonEmptyText(message['role'], 'unknown')
      const timestamp = firstNonEmptyText(message['timestamp'])
      const timeNote = timestamp
        ? tr('channel.desktop.conversation_message_time', { timestamp })
        : ''
      lines.push(
        tr('channel.desktop.conversation_message', {
          role,
          time: timeNote,
          text: firstNonEmptyText(message['text'], message['content']),
        }),
      )
    }
    return lines.join('\n')
  }

  private renderCapabilities(capabilities: Record<string, unknown>): string {
    const actorId = firstNonEmptyText(capabilities['actor_id'], 'unknown')
    const displayName = firstNonEmptyText(capabilities['display_name'], actorId)
    const presets = Array.isArray(capabilities['presets']) ? capabilities['presets'] : []
    const presetLines = presets
      .filter((preset): preset is Record<string, unknown> => Boolean(asRecord(preset)))
      .map((preset) => {
        const id = firstNonEmptyText(preset['id'], 'unknown')
        const name = firstNonEmptyText(preset['name'], id)
        const description = firstNonEmptyText(preset['description'])
        const descriptionNote = description
          ? tr('channel.desktop.capabilities_preset_description', { description })
          : ''
        return tr('channel.desktop.capabilities_preset', { id, name, description: descriptionNote })
      })
    const subagents = Array.isArray(capabilities['subagents'])
      ? capabilities['subagents'].map((name) => String(name)).filter(Boolean)
      : []
    const operations = Array.isArray(capabilities['operations'])
      ? capabilities['operations'].map((name) => String(name)).filter(Boolean)
      : []
    const none = tr('channel.desktop.capabilities_none')
    const lines: string[] = [
      tr('channel.desktop.capabilities_header', { display_name: displayName, actor_id: actorId }),
      tr('channel.desktop.capabilities_summary', {
        local_agents: booleanText(capabilities['local_agents']),
        permissions_mode: firstNonEmptyText(capabilities['permissions_mode'], 'unknown'),
        approvals_reviewer: firstNonEmptyText(capabilities['approvals_reviewer'], 'unknown'),
      }),
      tr('channel.desktop.capabilities_presets', {
        presets: presetLines.length > 0 ? presetLines.join('; ') : none,
      }),
      tr('channel.desktop.capabilities_subagents', {
        subagents: subagents.length > 0 ? subagents.join(', ') : none,
      }),
      tr('channel.desktop.capabilities_operations', {
        operations: operations.length > 0 ? operations.join(', ') : none,
      }),
    ]
    return lines.join('\n')
  }

  private renderLocalAgent(payload: Record<string, unknown>): string | null {
    const sessionId = firstNonEmptyText(payload['session_id'])
    if (!sessionId) return null
    const agentId = firstNonEmptyText(payload['agent_id'], sessionId)
    const preset = firstNonEmptyText(payload['preset'])
    const presetNote = preset ? tr('channel.desktop.local_agent_preset', { preset }) : ''
    if (payload['cancelled'] === true || payload['cancelled'] === false) {
      return tr('channel.desktop.local_agent_cancelled', {
        session_id: sessionId,
        cancelled: booleanText(payload['cancelled']),
      })
    }
    if (payload['created'] === true) {
      return tr('channel.desktop.local_agent_started', {
        session_id: sessionId,
        agent_id: agentId,
        preset: presetNote,
      })
    }
    if (payload['resumed'] === true) {
      const liveReused = payload['live_reused']
      const liveNote =
        liveReused === true || liveReused === false
          ? tr('channel.desktop.local_agent_live_reused', { live_reused: booleanText(liveReused) })
          : ''
      return tr('channel.desktop.local_agent_resumed', {
        session_id: sessionId,
        agent_id: agentId,
        preset: presetNote,
        live_reused: liveNote,
      })
    }
    return null
  }

  private renderStatus(status: unknown): string {
    const summary = typeof status === 'string' ? status : JSON.stringify(status, null, 2)
    return tr('channel.desktop.status_header', { status: summary })
  }

  private renderApproval(envelope: DesktopEnvelope, participantId: string): string {
    const payload = envelope.payload ?? {}
    const [actor, idField, idValue] = this.approvalIdentity(payload)
    const tool = String(
      payload['tool_name'] || payload['method'] || tr('channel.desktop.unknown_operation'),
    )
    const detail = this.summarizeDetail(payload['input'], payload['params'])
    const conversationId = this.resolveConversationId(envelope, payload)
    const context = this.contextLine(envelope, { actor, conversationId })

    const accept = jsonExtra({ [idField]: idValue, decision: 'accept' })
    const decline = jsonExtra({ [idField]: idValue, decision: 'decline' })
    const note =
      typeof payload['method'] === 'string' &&
      payload['method'] === 'item/permissions/requestApproval'
        ? tr('channel.desktop.permission_note')
        : ''

    return tr('channel.desktop.approval', {
      context,
      tool,
      detail,
      participant: participantId,
      conversation: conversationId,
      accept,
      decline,
      note,
    })
  }

  private renderUserInput(envelope: DesktopEnvelope, participantId: string): string {
    const payload = envelope.payload ?? {}
    const [actor, idField, idValue] = this.approvalIdentity(payload)
    const conversationId = this.resolveConversationId(envelope, payload)
    const context = this.contextLine(envelope, { actor, conversationId })

    const questions = extractQuestions(payload)
    if (questions.length > 0) {
      const header = [
        tr('channel.desktop.question_title'),
        context,
        tr('channel.desktop.answer_each'),
      ]
      const replyLines = this.userInputReplyLines(participantId, conversationId, idField, idValue)
      const fullText = [...header, ...renderQuestionLines(questions, true), ...replyLines].join(
        '\n',
      )
      if (fullText.length <= FOLD_THRESHOLD) return fullText
      const filePath = this.details.writeDetail(detailKey(envelope), fullText)
      const compactText = [...header, ...renderQuestionLines(questions, false), ...replyLines].join(
        '\n',
      )
      return `${compactText}\n${tr('channel.desktop.questions_folded', { path: filePath })}`
    }

    const detail = this.summarizeDetail(payload['input'], payload['params'])
    const accept = jsonExtra({ [idField]: idValue, decision: 'accept' })
    const decline = jsonExtra({ [idField]: idValue, decision: 'decline' })
    return tr('channel.desktop.input', {
      context,
      detail,
      participant: participantId,
      conversation: conversationId,
      accept,
      decline,
    })
  }

  private userInputReplyLines(
    participantId: string,
    conversationId: string,
    idField: string,
    idValue: string,
  ): string[] {
    const answers = jsonExtra({
      [idField]: idValue,
      answers: {
        [tr('channel.desktop.answer_question_example')]: tr('channel.desktop.answer_value_example'),
      },
    })
    const decline = jsonExtra({ [idField]: idValue, decision: 'decline' })
    return [
      tr('channel.desktop.answer_reply', {
        participant: participantId,
        conversation: conversationId,
        answers,
      }),
      tr('channel.desktop.answer_decline', { decline }),
    ]
  }

  /**
   * Display name and reply field of an approval/user-input request.
   *
   * Every Workbench actor resolves uniformly: it names itself through
   * `actor_label`/`actor_id` and may declare which request field a reply must
   * echo. Only the known fields are accepted so an untrusted payload cannot
   * inject an arbitrary JSON key.
   */
  private approvalIdentity(payload: Record<string, unknown>): [string, string, string] {
    const actorLabel = firstNonEmptyText(payload['actor_label'], payload['actor_id'], 'DSH')
    const declaredField = payload['request_id_field']
    const idField =
      typeof declaredField === 'string' && APPROVAL_ID_FIELDS.has(declaredField)
        ? declaredField
        : 'request_id'
    const idValue = firstNonEmptyText(
      payload[idField],
      payload['request_id'],
      payload['server_request_id'],
    )
    return [actorLabel, idField, idValue]
  }

  private resolveConversationId(
    envelope: DesktopEnvelope,
    payload: Record<string, unknown>,
  ): string {
    return (
      asNonEmptyString(envelope.conversation_id) ??
      asNonEmptyString(payload['session_id']) ??
      asNonEmptyString(payload['threadId']) ??
      ''
    )
  }

  private contextLine(
    envelope: DesktopEnvelope,
    options: { actor?: string; conversationId?: string } = {},
  ): string {
    const parts: string[] = []
    if (options.actor) {
      parts.push(tr('channel.desktop.context_source', { actor: options.actor }))
    }
    const cid =
      options.conversationId !== undefined ? options.conversationId : envelope.conversation_id
    if (cid) {
      parts.push(tr('channel.desktop.context_conversation', { conversation: cid }))
    }
    return parts.length > 0 ? `${parts.join(' ')}\n` : ''
  }

  private summarizeDetail(...candidates: unknown[]): string {
    for (const candidate of candidates) {
      if (candidate === null || candidate === undefined) continue
      if (typeof candidate === 'string') return truncateText(candidate)
      if (typeof candidate === 'object' && !Array.isArray(candidate)) {
        const rec = candidate as Record<string, unknown>
        for (const key of ['command', 'cmd', 'path', 'file_path', 'filePath', 'pattern', 'url']) {
          const val = rec[key]
          if (typeof val === 'string' && val) {
            return `${key}=${truncateText(val)}`
          }
        }
        return truncateText(JSON.stringify(rec))
      }
      return truncateText(JSON.stringify(candidate))
    }
    return tr('channel.desktop.no_detail')
  }
}

export function renderDesktopInbound(
  envelope: unknown,
  participantId: string,
  dispatcher: DesktopDispatcher,
): string | null {
  const parsed = parseDesktopEnvelope(envelope)
  if (!parsed) return null
  return dispatcher.route(parsed, participantId)
}
