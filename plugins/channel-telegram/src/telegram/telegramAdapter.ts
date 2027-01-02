import { trTelegram as tr } from '../i18n.js'
import type { TelegramMessageLike, TelegramUpdateLike } from './telegram.js'

const REFERENCE_PREVIEW_LIMIT = 1000

/** An inbound update cannot become a valid Coworker event; it is dropped instead of retried. */
export class TelegramUpdateFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TelegramUpdateFormatError'
  }
}

export type TelegramChatKind = 'private' | 'group' | 'channel'

/** What the Bot needs to know about a chat it heard from (Python `TelegramContact`). */
export interface TelegramContactInfo {
  chatId: number
  kind: TelegramChatKind
  displayName: string
  username: string
}

/** The one downloadable media item of a message. */
export interface TelegramMedia {
  fileId: string
  /** Telegram field the item came from. */
  kind: 'photo' | 'animation' | 'video' | 'video_note' | 'audio' | 'voice' | 'document'
  filename: string
  mediaType: string
  labelKey: string
  /** Size declared by Telegram, when known. */
  fileSize?: number
  /** The name the sender gave the file, when there is one. */
  declaredName?: string
}

type Dict = Record<string, unknown>

function dict(value: unknown): Dict | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Dict) : null
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

function trimmed(value: unknown): string {
  return str(value).trim()
}

/** The `message` or `channel_post` carried by an update, if any. */
export function messageForUpdate(update: TelegramUpdateLike): TelegramMessageLike | null {
  for (const key of ['message', 'channel_post'] as const) {
    const message = update[key]
    if (message && typeof message === 'object') return message
  }
  return null
}

export function chatKind(chatType: string): TelegramChatKind {
  if (chatType === 'private') return 'private'
  if (chatType === 'group' || chatType === 'supergroup') return 'group'
  if (chatType === 'channel') return 'channel'
  throw new TelegramUpdateFormatError(tr('channel.telegram.chat_type_invalid', { type: chatType }))
}

/** Identify the chat behind a message; an update without a usable chat is malformed. */
export function contactFor(message: TelegramMessageLike): TelegramContactInfo {
  const chat = dict(message.chat)
  const chatId = chat?.['id']
  if (!chat || typeof chatId !== 'number') {
    throw new TelegramUpdateFormatError(tr('channel.telegram.chat_invalid'))
  }
  const kind = chatKind(str(chat['type'] ?? ''))
  const username = str(chat['username'] ?? '')
  const displayName =
    kind === 'private'
      ? [trimmed(chat['first_name']), trimmed(chat['last_name'])].filter(Boolean).join(' ')
      : trimmed(chat['title'])
  return {
    chatId,
    kind,
    displayName: displayName || (username ? `@${username}` : ''),
    username,
  }
}

/** A forum topic's `message_thread_id`; `null` for ordinary chats. */
export function conversationIdFor(message: TelegramMessageLike): string | null {
  const threadId = message.message_thread_id
  return typeof threadId === 'number' ? String(threadId) : null
}

const MEDIA_CANDIDATES: ReadonlyArray<{
  key: 'animation' | 'video' | 'video_note' | 'audio' | 'voice' | 'document'
  fallbackType: string
  labelKey: string
  suffix: string
}> = [
  // Telegram also exposes animations through the document compatibility field,
  // so the more specific form is checked before the general document fallback.
  {
    key: 'animation',
    fallbackType: 'video/mp4',
    labelKey: 'channel.telegram.animation',
    suffix: '.mp4',
  },
  { key: 'video', fallbackType: 'video/mp4', labelKey: 'channel.telegram.video', suffix: '.mp4' },
  {
    key: 'video_note',
    fallbackType: 'video/mp4',
    labelKey: 'channel.telegram.video_note',
    suffix: '.mp4',
  },
  { key: 'audio', fallbackType: 'audio/mpeg', labelKey: 'channel.telegram.audio', suffix: '.mp3' },
  { key: 'voice', fallbackType: 'audio/ogg', labelKey: 'channel.telegram.voice', suffix: '.ogg' },
  {
    key: 'document',
    fallbackType: 'application/octet-stream',
    labelKey: 'channel.telegram.file',
    suffix: '.bin',
  },
]

function leaf(filename: string): string {
  const parts = filename.split(/[\\/]/)
  return parts[parts.length - 1] ?? filename
}

/** The media attached to a message: the largest photo, or the first media field present. */
export function mediaFor(message: TelegramMessageLike): TelegramMedia | null {
  if (Array.isArray(message.photo)) {
    for (let i = message.photo.length - 1; i >= 0; i -= 1) {
      const photo = dict(message.photo[i])
      const fileId = trimmed(photo?.['file_id'])
      if (!photo || !fileId) continue
      const unique = trimmed(photo['file_unique_id']) || fileId
      return {
        fileId,
        kind: 'photo',
        filename: `telegram-photo-${unique}.jpg`,
        mediaType: 'image/jpeg',
        labelKey: 'channel.telegram.image',
        ...(typeof photo['file_size'] === 'number' ? { fileSize: photo['file_size'] } : {}),
      }
    }
  }
  for (const spec of MEDIA_CANDIDATES) {
    const payload = dict(message[spec.key])
    const fileId = trimmed(payload?.['file_id'])
    if (!payload || !fileId) continue
    const declaredName = leaf(trimmed(payload['file_name']))
    const unique = trimmed(payload['file_unique_id']) || fileId
    return {
      fileId,
      kind: spec.key,
      filename: declaredName || `telegram-${spec.key}-${unique}${spec.suffix}`,
      mediaType: trimmed(payload['mime_type']) || spec.fallbackType,
      labelKey: spec.labelKey,
      ...(declaredName ? { declaredName } : {}),
      ...(typeof payload['file_size'] === 'number' ? { fileSize: payload['file_size'] } : {}),
    }
  }
  return null
}

function mediaSummary(media: TelegramMedia, overrides?: { filename?: string; mediaType?: string }) {
  return tr('channel.telegram.media_summary', {
    kind: tr(media.labelKey),
    filename: overrides?.filename ?? media.filename,
    media_type: overrides?.mediaType ?? media.mediaType,
  })
}

function coordinates(location: unknown): { latitude: unknown; longitude: unknown } {
  const loc = dict(location)
  const latitude = loc?.['latitude']
  const longitude = loc?.['longitude']
  return {
    latitude: typeof latitude === 'number' ? latitude : '-',
    longitude: typeof longitude === 'number' ? longitude : '-',
  }
}

/** Text for message types that carry no text or media (sticker, contact, location, poll, ...). */
function structuredSummary(message: TelegramMessageLike): string {
  const sticker = dict(message.sticker)
  if (sticker) {
    const emoji = trimmed(sticker['emoji'])
    return tr('channel.telegram.sticker', { emoji: emoji ? ` ${emoji}` : '' })
  }

  const contact = dict(message.contact)
  if (contact) {
    const userId = contact['user_id']
    return tr('channel.telegram.contact', {
      name:
        [trimmed(contact['first_name']), trimmed(contact['last_name'])].filter(Boolean).join(' ') ||
        '-',
      phone: str(contact['phone_number'] ?? '') || '-',
      user: typeof userId === 'number' ? userId : '-',
    })
  }

  const venue = dict(message.venue)
  if (venue) {
    const { latitude, longitude } = coordinates(venue['location'])
    return tr('channel.telegram.venue', {
      title: str(venue['title'] ?? '') || '-',
      address: str(venue['address'] ?? '') || '-',
      latitude,
      longitude,
    })
  }

  const location = dict(message.location)
  if (location) {
    const { latitude, longitude } = coordinates(location)
    return tr('channel.telegram.location', { latitude, longitude })
  }

  const poll = dict(message.poll)
  if (poll) {
    const options = Array.isArray(poll['options']) ? poll['options'] : []
    const texts = options.map((option) => trimmed(dict(option)?.['text'])).filter(Boolean)
    return tr('channel.telegram.poll', {
      question: str(poll['question'] ?? '') || '-',
      options: texts.join(' / ') || '-',
    })
  }

  const dice = dict(message.dice)
  if (dice) {
    const value = dice['value']
    return tr('channel.telegram.dice', {
      emoji: str(dice['emoji'] ?? '') || '🎲',
      value: typeof value === 'number' ? value : '-',
    })
  }

  if (dict(message.story)) return tr('channel.telegram.story')
  return ''
}

function senderFields(sender: Dict): { sender: unknown; username: string; name: string } {
  const id = sender['id']
  const username = trimmed(sender['username'])
  const name =
    trimmed(sender['title']) ||
    [trimmed(sender['first_name']), trimmed(sender['last_name'])].filter(Boolean).join(' ')
  return {
    sender: typeof id === 'number' ? id : '?',
    username: username ? `@${username}` : '-',
    name: name || '-',
  }
}

function senderLabelForMessage(message: TelegramMessageLike): string {
  const sender = dict(message.sender_chat) ?? dict(message.from)
  if (!sender) return tr('channel.telegram.sender_unknown')
  return tr('channel.telegram.sender_identity', senderFields(sender))
}

function senderLabelForOrigin(origin: Dict): string {
  const kind = str(origin['type'] ?? '')
  if (kind === 'user' && dict(origin['sender_user'])) {
    return tr('channel.telegram.sender_identity', senderFields(dict(origin['sender_user'])!))
  }
  if (kind === 'hidden_user') return trimmed(origin['sender_user_name'])
  const payload = dict(kind === 'chat' ? origin['sender_chat'] : origin['chat'])
  return payload ? tr('channel.telegram.sender_identity', senderFields(payload)) : ''
}

function truncatePreview(value: string): string {
  const normalized = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (normalized.length <= REFERENCE_PREVIEW_LIMIT) return normalized
  return `${normalized.slice(0, REFERENCE_PREVIEW_LIMIT - 1).replace(/\s+$/, '')}…`
}

function referenceBlock(key: string, sender: string, preview: string): string {
  const quoted = truncatePreview(preview)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  return tr(key, { sender, content: quoted })
}

/** A short description of a referenced message: media, structured type, then its text. */
function messagePreview(message: TelegramMessageLike): string {
  const parts: string[] = []
  const media = mediaFor(message)
  if (media) parts.push(mediaSummary(media))
  const structured = structuredSummary(message)
  if (structured) parts.push(structured)
  const text = messageText(message).trim()
  if (text) parts.push(text)
  return parts.join(' ') || tr('channel.telegram.reference_unavailable')
}

function replyPrefix(message: TelegramMessageLike): string {
  const quoteText = trimmed(dict(message.quote)?.['text'])

  const replied = message.reply_to_message
  if (replied && typeof replied === 'object') {
    return referenceBlock(
      'channel.telegram.reply',
      senderLabelForMessage(replied),
      quoteText || messagePreview(replied),
    )
  }

  const external = dict(message.external_reply)
  if (external) {
    const origin = dict(external['origin'])
    return referenceBlock(
      'channel.telegram.external_reply',
      (origin && senderLabelForOrigin(origin)) || tr('channel.telegram.sender_unknown'),
      quoteText || messagePreview(external as unknown as TelegramMessageLike),
    )
  }

  if (dict(message.reply_to_story)) {
    return referenceBlock(
      'channel.telegram.reply',
      tr('channel.telegram.sender_unknown'),
      tr('channel.telegram.story'),
    )
  }
  if (quoteText) {
    return referenceBlock(
      'channel.telegram.reply',
      tr('channel.telegram.sender_unknown'),
      quoteText,
    )
  }
  return ''
}

function forwardPrefix(message: TelegramMessageLike): string {
  const origin = dict(message.forward_origin)
  if (!origin || message.is_automatic_forward) return ''
  return tr('channel.telegram.forwarded_from', {
    sender: senderLabelForOrigin(origin) || tr('channel.telegram.sender_unknown'),
  })
}

/** `[Sender: ...]` line for group members; private chats and channels carry none. */
function senderPrefix(message: TelegramMessageLike): string {
  const chatType = str(dict(message.chat)?.['type'] ?? '')
  if (chatType !== 'group' && chatType !== 'supergroup') return ''
  const sender = dict(message.sender_chat) ?? dict(message.from)
  if (!sender) return ''
  return tr('channel.telegram.group_sender', senderFields(sender))
}

function messageText(message: TelegramMessageLike): string {
  return str(message.text ?? message.caption ?? '')
}

/**
 * The text the model sees for one Telegram message (Python `message_content`):
 * chat header, group sender, forward origin, quoted reference, then the body.
 *
 * `downloaded` names the attachment that was actually saved, when its type was
 * refined while downloading; without it the declared media info is shown.
 */
export function messageContent(
  message: TelegramMessageLike,
  media: TelegramMedia | null = mediaFor(message),
  downloaded?: { filename: string; media_type: string } | null,
): string {
  const kind = chatKind(str(dict(message.chat)?.['type'] ?? ''))
  const header = tr('channel.telegram.chat_header', { type: tr(`channel.telegram.chat_${kind}`) })
  const text = messageText(message)
  let body: string
  if (media) {
    const summary = mediaSummary(
      media,
      downloaded ? { filename: downloaded.filename, mediaType: downloaded.media_type } : undefined,
    )
    body = text ? `${summary}\n${text}` : summary
  } else {
    body = text || structuredSummary(message) || tr('channel.telegram.unsupported')
  }
  return `${header}${senderPrefix(message)}${forwardPrefix(message)}${replyPrefix(message)}${body}`
}
