import { trWeCom as tr } from '../i18n.js'

const QUOTE_CONTENT_MAX_LEN = 100

/** Label of a quoted media message by its type (Python `_MEDIA_TYPE_KEYS`). */
const MEDIA_TYPE_LABEL_KEYS: Record<string, string> = {
  image: 'channel.wecom.image',
  file: 'channel.wecom.file',
  video: 'channel.wecom.video',
}

type Dict = Record<string, unknown>

function dict(value: unknown): Dict | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Dict) : null
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

/** The message being quoted, whichever field WeCom used to carry it. */
export function quotedPayload(body: Dict): Dict | null {
  return dict(body['msgquote']) ?? dict(body['quote'])
}

/** Text of a text, voice (transcript), or mixed message; empty for media-only messages. */
export function frameText(body: Dict): string {
  const msgtype = str(body['msgtype'])
  if (msgtype === 'text' || msgtype === 'voice') {
    return str(dict(body[msgtype])?.['content'])
  }
  if (msgtype === 'mixed') {
    const items = Array.isArray(dict(body['mixed'])?.['msg_item'])
      ? (dict(body['mixed'])!['msg_item'] as unknown[])
      : []
    return items
      .map((item) =>
        dict(item)?.['msgtype'] === 'text' ? str(dict(dict(item)!['text'])?.['content']) : '',
      )
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/** `[sender userid=...]` line for group messages (Python `_sender_prefix`). */
export function senderPrefix(body: Dict): string {
  if (str(body['chattype'] ?? 'single') !== 'group') return ''
  const userid = str(dict(body['from'])?.['userid'])
  if (!userid) return ''
  return tr('channel.wecom.group_sender', { userid })
}

/**
 * The quoted message as a prefix line (Python `_quote_prefix`).
 *
 * Text, voice, and mixed quotes show (the start of) their text, media quotes
 * name the media, and any other type says that it cannot be previewed. The
 * quote is attributed to its sender, or to the Bot itself when it wrote it.
 */
export function quotePrefix(body: Dict): string {
  const quote = quotedPayload(body)
  if (!quote) return ''
  const qtype = str(quote['msgtype'])
  const fromUser = str(quote['from_userid'])
  let prefix: string
  let possessive: string
  if (fromUser && fromUser === str(body['aibotid'])) {
    prefix = tr('channel.wecom.quote_self')
    possessive = tr('channel.wecom.quote_self_possessive')
  } else if (fromUser) {
    prefix = tr('channel.wecom.quote_user', { user: fromUser })
    possessive = tr('channel.wecom.quote_user_possessive', { user: fromUser })
  } else {
    prefix = tr('channel.wecom.quote')
    possessive = tr('channel.wecom.quote_possessive')
  }

  if (qtype === 'text' || qtype === 'voice') {
    const content = str(dict(quote[qtype])?.['content'])
    if (!content) return ''
    return tr('channel.wecom.quote_text', { prefix, content: truncate(content) })
  }
  if (qtype === 'mixed') {
    const items = Array.isArray(dict(quote['mixed'])?.['msg_item'])
      ? (dict(quote['mixed'])!['msg_item'] as unknown[])
      : []
    const parts = items.map((item) =>
      dict(item)?.['msgtype'] === 'text' ? str(dict(dict(item)!['text'])?.['content']) : '',
    )
    const content = parts.filter(Boolean).join('\n')
    const imageCount = items.filter((item) => dict(item)?.['msgtype'] === 'image').length
    const imageHint = imageCount ? tr('channel.wecom.image_count', { count: imageCount }) : ''
    if (!content) return ''
    return tr('channel.wecom.quote_mixed', {
      prefix,
      content: truncate(content),
      image_hint: imageHint,
    })
  }
  const labelKey = MEDIA_TYPE_LABEL_KEYS[qtype]
  if (labelKey) {
    const payload = dict(quote[qtype]) ?? {}
    const name = str(payload['name'] || payload['filename'])
    const label = qtype === 'file' && name ? tr('channel.wecom.named_file', { name }) : tr(labelKey)
    return tr('channel.wecom.quote_media', { possessive, label, suffix: '' })
  }
  if (qtype) return tr('channel.wecom.quote_unavailable', { possessive, type: qtype })
  return ''
}

function truncate(text: string): string {
  return text.length <= QUOTE_CONTENT_MAX_LEN ? text : `${text.slice(0, QUOTE_CONTENT_MAX_LEN)}...`
}

/** What the agent reads for one inbound frame: sender, quoted message, then the text. */
export function frameContent(body: Dict): string {
  return `${senderPrefix(body)}${quotePrefix(body)}${frameText(body)}`
}

/** Append download-failure notices to a frame's text (Python `frame_to_event`). */
export function withAttachmentNotices(content: string, notices: readonly string[]): string {
  if (notices.length === 0) return content
  return [content, ...notices].join('\n').replace(/^\n+/, '')
}

/**
 * Notice for an attachment that is missing or could not be downloaded. A file
 * is named, an image of a mixed message is numbered, otherwise its type is
 * stated; quoted attachments say so.
 */
export function downloadFailureNotice(
  msgtype: string,
  media: Dict,
  options: { quoted: boolean; index?: number },
): string {
  let label: string
  const name = str(media['name'] || media['filename'])
  if (msgtype === 'file' && name) {
    label = tr('channel.wecom.named_file', { name })
  } else if (msgtype === 'image' && options.index !== undefined) {
    label = tr('channel.wecom.numbered_image', { index: options.index })
  } else {
    label = tr(MEDIA_TYPE_LABEL_KEYS[msgtype] ?? 'channel.wecom.file')
  }
  return tr(
    options.quoted
      ? 'channel.wecom.quote_attachment_download_failed'
      : 'channel.wecom.attachment_download_failed',
    { attachment: label },
  )
}
