import type { ContentBlock, IncomingAttachment } from '@coworker/contracts'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import { currentLocale, tr } from '@coworker/i18n'

export type { IncomingAttachment } from '@coworker/contracts'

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

/**
 * Non-channel system sources keep their catalog labels. External channel names
 * are resolved dynamically through `channelMeta.resolveSourceLabel`; runtimes
 * without channel metadata fall back to the generic `source.<id>` catalog key.
 */
const SYSTEM_SOURCE_KEYS: Record<string, string> = {
  file: 'source.file',
  rest: 'source.rest',
  web_chat: 'source.web_chat',
  websocket: 'source.websocket',
  bubble: 'source.bubble',
  sprite: 'source.sprite',
  // The main line talking to a sprite; the sprite reads it as the sender.
  main: 'source.main',
  codex: 'source.codex',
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
 * Localized label of an inbound event's source: system sources from the
 * catalog, live channels from the channel metadata, bare runtimes from the
 * generic `source.<id>` catalog key, else the raw source string.
 */
function resolveSourceLabel(source: string, channelMeta?: ChannelMetadataQuery): string {
  const systemKey = SYSTEM_SOURCE_KEYS[source]
  if (systemKey) return tr(systemKey)
  const dynamic = channelMeta?.resolveSourceLabel(source, currentLocale())
  if (dynamic) return dynamic
  const key = `source.${source}`
  const label = tr(key)
  return label === key ? source : label
}

/**
 * Formats a single inbound event identically to Python's
 * `src/coworker/agent/incoming_content.py::format_event_text`.
 */
export function formatEventText(event: IncomingEvent, channelMeta?: ChannelMetadataQuery): string {
  if (SELF_DESCRIBING_SOURCES.has(event.source)) {
    return event.content
  }
  if (SYSTEM_SOURCES.has(event.source)) {
    return tr('incoming.system', { content: event.content })
  }
  const sourceLabel = resolveSourceLabel(event.source, channelMeta)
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
export function buildContentBlocks(
  events: IncomingEvent[],
  channelMeta?: ChannelMetadataQuery,
): string | ContentBlock[] {
  if (events.length === 1 && !(events[0]?.attachments && events[0].attachments.length > 0)) {
    return formatEventText(events[0]!, channelMeta)
  }

  const blocks: ContentBlock[] = []
  for (const event of events) {
    const attachments = event.attachments ?? []
    if (event.content || attachments.length > 0) {
      blocks.push({ type: 'text', text: formatEventText(event, channelMeta) })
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
