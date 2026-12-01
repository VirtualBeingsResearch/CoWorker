import type { ContentBlock } from '@coworker/contracts'
import { tr } from '@coworker/i18n'

export interface IncomingAttachment {
  filename: string
  media_type: string
  saved_path: string
  data?: string | null
}

export interface IncomingEvent {
  event_id?: string
  participant_id: string
  content: string
  conversation_id?: string | null
  source: string
  timestamp?: string
  attachments?: IncomingAttachment[]
  raw?: Record<string, unknown>
}

const SOURCE_LABEL_KEYS: Record<string, string> = {
  file: 'source.file',
  rest: 'source.rest',
  web_chat: 'source.web_chat',
  websocket: 'source.websocket',
  wecom: 'source.wecom',
  weixin: 'source.weixin',
  telegram: 'source.telegram',
  coworker_desktop: 'source.coworker_desktop',
  desktop: 'source.coworker_desktop',
  bubble: 'source.bubble',
  sprite: 'source.sprite',
  // The main line talking to a sprite; the sprite reads it as the sender.
  main: 'source.main',
  admin_direct: 'source.admin_direct',
  codex: 'source.codex',
  openai: 'source.openai',
}

const SELF_DESCRIBING_SOURCES = new Set([
  'alarm',
  'code_job',
  'task_reminder',
  'progress_reminder',
  'progress_expired',
  'channel_upload',
  'web_async',
  'memory_compression',
])

const SYSTEM_SOURCES = new Set(['system', 'compress_memory'])

/**
 * Whether an inbound event says anything: text the Agent can read, or an
 * attachment it can open. An event with neither is not a message — delivering
 * it would only leave the model answering an empty turn.
 */
export function hasInboundContent(
  content: string,
  attachments?: readonly unknown[] | null,
): boolean {
  return content.trim().length > 0 || (attachments?.length ?? 0) > 0
}

/**
 * Formats a single inbound event identically to Python's
 * `src/coworker/agent/incoming_content.py::format_event_text`.
 */
export function formatEventText(event: IncomingEvent): string {
  if (SELF_DESCRIBING_SOURCES.has(event.source)) {
    return event.content
  }
  if (SYSTEM_SOURCES.has(event.source)) {
    return tr('incoming.system', { content: event.content })
  }
  const sourceKey = SOURCE_LABEL_KEYS[event.source]
  const sourceLabel = sourceKey ? tr(sourceKey) : event.source
  const conversationLabel = event.conversation_id ? `[conversation:${event.conversation_id}]` : ''
  return tr('incoming.message', {
    source: sourceLabel,
    participant: event.participant_id,
    conversation: conversationLabel,
    content: event.content,
  })
}

/**
 * Builds model-facing content for one or more batched inbound events,
 * preserving sender, conversation_id, and attachments identically to Python.
 */
export function buildContentBlocks(events: IncomingEvent[]): string | ContentBlock[] {
  if (events.length === 1 && !(events[0]?.attachments && events[0].attachments.length > 0)) {
    return formatEventText(events[0]!)
  }

  const blocks: ContentBlock[] = []
  for (const event of events) {
    const attachments = event.attachments ?? []
    if (event.content || attachments.length > 0) {
      blocks.push({ type: 'text', text: formatEventText(event) })
    }
    for (const att of attachments) {
      const attachmentKind = tr(
        att.media_type.startsWith('video/') ? 'incoming.video_attachment' : 'incoming.attachment',
      )
      blocks.push({
        type: 'text',
        text: tr('incoming.saved_attachment', {
          kind: attachmentKind,
          filename: att.filename,
          path: att.saved_path,
        }),
      })
      if (att.media_type.startsWith('image/') && att.data) {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: att.media_type,
            data: att.data,
          },
          _filename: att.filename,
          _saved_path: att.saved_path,
        })
      } else if (att.media_type === 'application/pdf' && att.data) {
        blocks.push({
          type: 'document',
          source: {
            type: 'base64',
            media_type: att.media_type,
            data: att.data,
          },
          _filename: att.filename,
          _saved_path: att.saved_path,
        })
      }
    }
  }
  return blocks
}
