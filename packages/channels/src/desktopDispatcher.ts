import { getLogger, tr } from '@coworker/core'
import type { DesktopRegistry } from './desktopRegistry.js'

const log = getLogger('channels.desktopDispatcher')

const DETAIL_LIMIT = 240
const FOLD_THRESHOLD = 600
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

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/** Fields an approval/user-input reply may use to identify the request. */
const APPROVAL_ID_FIELDS = new Set(['request_id', 'server_request_id', 'approval_id'])

function firstNonEmptyText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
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
 * Parse and minimally validate an untrusted raw wire object as a `DesktopEnvelopeV1`.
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

/**
 * Route and render CoWorker Desktop wire envelopes to concise agent-visible text
 * or `null` to consume silently.
 * Matches Python `src/coworker/channels/stream/desktop/dispatcher.py`.
 */
export class DesktopDispatcher {
  constructor(private readonly registry: DesktopRegistry) {}

  get desktopRegistry(): DesktopRegistry {
    return this.registry
  }

  route(envelope: DesktopEnvelope, participantId: string): string | null {
    if (
      envelope.protocol_version !== undefined &&
      envelope.protocol_version !== null &&
      envelope.protocol_version !== 1
    ) {
      log.warn('Ignored unsupported CoWorker Desktop protocol envelope')
      return null
    }

    const eventType = envelope.type
    const payload = envelope.payload ?? {}

    if (eventType === 'desktop.actor.snapshot') {
      this.registry.ingestSnapshot(payload, participantId)
      return null
    }
    if (eventType === 'desktop.command.result') {
      if (payload['ok'] === true) return null
      return this.renderError(envelope, tr('channel.desktop.command_rejected'))
    }
    if (eventType === 'desktop.server_request.resolved') {
      return null
    }
    if (eventType === 'desktop.error') {
      return this.renderError(envelope, tr('channel.desktop.reported_error'))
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
        return this.maybeFold(msg, detailKey(envelope))
      }
      return ''
    }
    return tr('channel.desktop.unknown_event', { type: eventType })
  }

  private maybeFold(text: string, key: string): string {
    if (text.length <= FOLD_THRESHOLD) return text
    const filePath = this.registry.writeDetail(key, text)
    const head = headLines(text, FOLD_HEAD_CHARS)
    return `${head}\n${tr('channel.desktop.folded', { path: filePath })}`
  }

  private renderError(envelope: DesktopEnvelope, fallback: string): string {
    const payload = envelope.payload ?? {}
    const message = String(payload['message'] || payload['error'] || payload['reason'] || fallback)
    const context = this.contextLine(envelope)
    const text = tr('channel.desktop.error', { context, message })
    return this.maybeFold(text, detailKey(envelope))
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
    const [actor, origIdField, idValue] = this.approvalIdentity(payload)
    const conversationId = this.resolveConversationId(envelope, payload)
    const context = this.contextLine(envelope, { actor, conversationId })

    const questions = extractQuestions(payload)
    if (questions.length > 0) {
      const idField = 'user_input_request_id'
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
      const filePath = this.registry.writeDetail(detailKey(envelope), fullText)
      const compactText = [...header, ...renderQuestionLines(questions, false), ...replyLines].join(
        '\n',
      )
      return `${compactText}\n${tr('channel.desktop.questions_folded', { path: filePath })}`
    }

    const detail = this.summarizeDetail(payload['input'], payload['params'])
    const accept = jsonExtra({ [origIdField]: idValue, decision: 'accept' })
    const decline = jsonExtra({ [origIdField]: idValue, decision: 'decline' })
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
   * Claude and Codex keep their historical fields. A dynamic actor (a DSH
   * preset such as `dsh:standard`) names itself through `actor_label` and may
   * declare which request field a reply must echo. Only the known fields are
   * accepted so an untrusted payload cannot inject an arbitrary JSON key.
   */
  private approvalIdentity(payload: Record<string, unknown>): [string, string, string] {
    const actorId = typeof payload['actor_id'] === 'string' ? payload['actor_id'].trim() : ''
    if (actorId === 'claude') {
      return ['Claude', 'request_id', firstNonEmptyText(payload['request_id'])]
    }
    // Absent actor_id is a legacy Codex envelope; `local` used the same fields.
    if (!actorId || actorId === 'codex' || actorId === 'local') {
      return ['Codex', 'server_request_id', firstNonEmptyText(payload['server_request_id'])]
    }
    const actorLabel = firstNonEmptyText(payload['actor_label']) || actorId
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
