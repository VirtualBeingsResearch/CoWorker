import { tr, type IncomingAttachment } from '@coworker/core'
import { trOpenAiCompat } from '../i18n.js'
import { saveInboundAttachment } from '@coworker/channels'

/** One chat-completions message as the channel reads it. */
export interface OpenAIMessageLike {
  role: string
  content?: unknown
  tool_call_id?: string | null
  tool_calls?: unknown
  name?: string | null
}

export const MAX_OPENAI_IMAGE_COUNT = 5
export const MAX_OPENAI_IMAGE_BYTES = 20 * 1024 * 1024
const SUPPORTED_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])
const DATA_URL_RE = /^data:(image\/(?:jpeg|png|gif|webp))(?:;charset=[^;]+)?;base64,(.+)$/is
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
}

/** Marker `saved_path` of an image that is still only Base64 in the request. */
export const INLINE_ATTACHMENT_SCHEME = 'inline://'

/** A decoded image of a request, before it is written to disk (Python's image dict). */
export interface OpenAIImageDict {
  filename: string
  media_type: string
  /** Base64 without whitespace. */
  data: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function tooLarge(name: string, size: number): Error {
  return new Error(tr('api.attachment.too_large', { name, size, limit: MAX_OPENAI_IMAGE_BYTES }))
}

/** Decode a data URL strictly; only the four image types and 20 MiB per image are accepted. */
export function dataUrlAttachment(url: string, index = 1): OpenAIImageDict {
  const match = DATA_URL_RE.exec(url.trim())
  if (!match) {
    throw new Error(trOpenAiCompat('api.openai.image_data_url_required'))
  }
  const mediaType = match[1]!.toLowerCase()
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)) {
    throw new Error(trOpenAiCompat('api.openai.image_unsupported_media', { media_type: mediaType }))
  }
  const encoded = match[2]!.replace(/\s+/g, '')
  // `Buffer.from(..., 'base64')` is lenient, so the shape is checked first:
  // only the Base64 alphabet, correctly padded, like Python's `b64decode(validate=True)`.
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error(trOpenAiCompat('api.openai.image_invalid_data'))
  }
  const raw = Buffer.from(encoded, 'base64')
  if (raw.byteLength > MAX_OPENAI_IMAGE_BYTES) {
    throw tooLarge(`image-${index}`, raw.byteLength)
  }
  return {
    filename: `image-${index}${IMAGE_EXTENSIONS[mediaType] ?? '.png'}`,
    media_type: mediaType,
    data: encoded,
  }
}

/** The image data URL carried by a content block, OpenAI-style or Anthropic-style. */
export function imageUrlFromBlock(block: Record<string, unknown>): string | null {
  const blockType = String(block['type'] ?? '')
  if (blockType === 'image_url') {
    const imageUrl = block['image_url']
    if (typeof imageUrl === 'string') return imageUrl.trim() || null
    const url = asRecord(imageUrl)?.['url']
    return typeof url === 'string' && url.trim() ? url.trim() : null
  }
  if (blockType === 'image') {
    const source = asRecord(block['source'])
    if (!source || String(source['type'] ?? '') !== 'base64') return null
    const mediaType = String(source['media_type'] ?? '')
      .trim()
      .toLowerCase()
    const data = String(source['data'] ?? '').replace(/\s+/g, '')
    if (!mediaType || !data) return null
    return `data:${mediaType};base64,${data}`
  }
  return null
}

/** Parse and validate the images of one message (user or tool). */
export function imageAttachmentsFromMessage(
  message: OpenAIMessageLike,
  startIndex = 1,
): OpenAIImageDict[] {
  const attachments: OpenAIImageDict[] = []
  const content = message.content
  if (typeof content === 'string') {
    const url = content.trim()
    if (url.toLowerCase().startsWith('data:image/')) {
      attachments.push(dataUrlAttachment(url, startIndex))
    }
    return attachments
  }
  if (!Array.isArray(content)) return attachments
  for (const raw of content) {
    const block = asRecord(raw)
    if (!block) continue
    const imageUrl = imageUrlFromBlock(block)
    if (imageUrl === null) continue
    attachments.push(dataUrlAttachment(imageUrl, startIndex + attachments.length))
    if (attachments.length > MAX_OPENAI_IMAGE_COUNT) {
      throw new Error(tr('api.attachment.count_exceeded', { limit: MAX_OPENAI_IMAGE_COUNT }))
    }
  }
  return attachments
}

/** Parse and validate the images of several messages under one request-wide limit. */
export function imageAttachmentsFromMessages(messages: OpenAIMessageLike[]): OpenAIImageDict[] {
  const attachments: OpenAIImageDict[] = []
  for (const message of messages) {
    attachments.push(...imageAttachmentsFromMessage(message, attachments.length + 1))
    if (attachments.length > MAX_OPENAI_IMAGE_COUNT) {
      throw new Error(tr('api.attachment.count_exceeded', { limit: MAX_OPENAI_IMAGE_COUNT }))
    }
  }
  return attachments
}

/** Whether a message holds at least one syntactically valid image. */
export function hasImageAttachment(message: OpenAIMessageLike): boolean {
  try {
    return imageAttachmentsFromMessage(message).length > 0
  } catch {
    return false
  }
}

/** Every `tool_call_id` and assistant `tool_calls[].id` mentioned by the messages. */
export function toolCallIdsFromMessages(messages: OpenAIMessageLike[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    const callId = String(message.tool_call_id ?? '').trim()
    if (callId) ids.add(callId)
    if (!Array.isArray(message.tool_calls)) continue
    for (const raw of message.tool_calls) {
      const found = String(asRecord(raw)?.['id'] ?? '').trim()
      if (found) ids.add(found)
    }
  }
  return ids
}

/** User messages that belong to the current turn: those after the last assistant/tool message. */
export function turnUserMessages(messages: OpenAIMessageLike[]): OpenAIMessageLike[] {
  let start = 0
  for (let i = 0; i < messages.length; i += 1) {
    const role = messages[i]?.role
    if (role === 'assistant' || role === 'tool') start = i + 1
  }
  return messages.slice(start).filter((m) => m.role === 'user')
}

export function lastUserMessage(messages: OpenAIMessageLike[]): OpenAIMessageLike | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'user') return message
  }
  return null
}

/** The last `tool` messages of the request, in order. */
export function trailingToolMessages(messages: OpenAIMessageLike[]): OpenAIMessageLike[] {
  const trailing: OpenAIMessageLike[] = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.role !== 'tool') break
    trailing.push(message)
  }
  return trailing.reverse()
}

/** An image dict as the channel hands it around before it reaches the disk. */
export function inlineAttachment(image: OpenAIImageDict): IncomingAttachment {
  return {
    filename: image.filename,
    media_type: image.media_type,
    saved_path: `${INLINE_ATTACHMENT_SCHEME}${image.filename}`,
    data: image.data,
  }
}

/** Whether an attachment still has to be written to disk. */
export function isInlineAttachment(attachment: IncomingAttachment): boolean {
  return (
    typeof attachment.data === 'string' &&
    attachment.data.length > 0 &&
    (!attachment.saved_path || attachment.saved_path.startsWith(INLINE_ATTACHMENT_SCHEME))
  )
}

/**
 * Write an image that arrived as Base64 in the request to the attachments
 * directory (Python `AttachmentStore.save`). Images stay inline as well.
 */
export function persistInlineAttachment(
  attachment: IncomingAttachment,
  attachmentsDir: string,
): IncomingAttachment {
  if (!isInlineAttachment(attachment)) return attachment
  return saveInboundAttachment({
    dataDir: attachmentsDir,
    buffer: Buffer.from(attachment.data as string, 'base64'),
    filename: attachment.filename || 'attachment',
    mediaType: attachment.media_type || 'application/octet-stream',
  })
}

/**
 * Whether the client answered the pending client-tool round with a user
 * message that carries images (Python `_is_image_user_followup`).
 */
export function isImageUserFollowup(
  messages: OpenAIMessageLike[],
  pendingCallIds: ReadonlySet<string>,
): boolean {
  if (pendingCallIds.size === 0) return false
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return false
  const mentioned = toolCallIdsFromMessages(messages)
  for (const id of pendingCallIds) {
    if (mentioned.has(id)) return hasImageAttachment(last)
  }
  return false
}
