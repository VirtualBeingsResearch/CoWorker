import { createHash } from 'node:crypto'
import {
  imageUrlFromBlock,
  toolCallIdsFromMessages,
  type OpenAIMessageLike,
} from './openaiImages.js'

/** Window origins remembered per resolver, oldest first (Python `_ORIGIN_LIMIT`). */
export const OPENAI_ORIGIN_LIMIT = 200
/** Marker role for a request that does not continue a remembered origin. */
export const ORIGIN_MISMATCH = '__mismatch__'

/** The user-message list of a window's first request. */
export type OpenAIOrigin = readonly string[]

/** Plain text of a message: its `text` parts, never its images (Python `_message_text`). */
export function openAIMessageText(message: OpenAIMessageLike): string {
  const content = message.content
  if (typeof content === 'string') {
    const text = content.trim()
    return /^data:image\/(jpeg|png|gif|webp);base64,/i.test(text) ? '' : text
  }
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const block = raw as Record<string, unknown>
    if (block['type'] === 'text' || ('text' in block && block['type'] !== 'image_url')) {
      const text = String(block['text'] ?? '')
      if (text) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

function imageUrls(message: OpenAIMessageLike): string[] {
  const content = message.content
  if (typeof content === 'string') {
    const url = content.trim()
    return url.toLowerCase().startsWith('data:image/') ? [url] : []
  }
  if (!Array.isArray(content)) return []
  const urls: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const url = imageUrlFromBlock(raw as Record<string, unknown>)
    if (url !== null) urls.push(url)
  }
  return urls
}

function sha12(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

/**
 * Fingerprint text of one message: its text plus one `[image:<digest>]` marker
 * per image, so two requests that differ only by image stay distinct windows
 * while whitespace at line ends does not matter.
 */
export function messageFingerprintText(message: OpenAIMessageLike): string {
  const text = openAIMessageText(message)
  const markers = imageUrls(message).map((url) => `[image:${sha12(url)}]`)
  if (markers.length === 0) return text
  return [text, ...markers].filter(Boolean).join('\n')
}

/** Trailing whitespace is ignored on every line (Python `_canonical`). */
function canonical(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
}

/** Text of the first system message, or an empty string. */
export function systemFingerprintText(messages: OpenAIMessageLike[]): string {
  for (const message of messages) {
    if (message.role === 'system') return openAIMessageText(message)
  }
  return ''
}

/** Fingerprint texts of every user message of the snapshot. */
export function userFingerprintTexts(messages: OpenAIMessageLike[]): string[] {
  return messages.filter((m) => m.role === 'user').map((m) => messageFingerprintText(m))
}

/** Window id from the originating system text and every user message (Python `_identity_fingerprint`). */
export function identityFingerprint(system: string, users: readonly string[]): string {
  const joinedUsers = users.map((text) => canonical(text)).join('\n---\n')
  return createHash('sha256')
    .update(`${canonical(system)}\n---\n${joinedUsers}`, 'utf8')
    .digest('hex')
    .slice(0, 16)
}

/** Pure window id of a request snapshot: its system text plus every user message. */
export function openAIConversationFingerprint(messages: OpenAIMessageLike[]): string {
  return identityFingerprint(systemFingerprintText(messages), userFingerprintTexts(messages))
}

/**
 * Role of the first message after the remembered first-request users, or
 * `null` when the history ends there. `ORIGIN_MISMATCH` means the remembered
 * users are not a prefix of this history. Assistant and tool messages between
 * those users are skipped.
 */
export function roleAfterOriginUsers(
  messages: OpenAIMessageLike[],
  origin: OpenAIOrigin,
): string | null {
  const remaining = [...origin]
  for (const message of messages) {
    const role = String(message?.role ?? '')
    if (role === '' || role === 'system') continue
    if (remaining.length > 0) {
      if (role === 'user') {
        if (messageFingerprintText(message) !== remaining[0]) return ORIGIN_MISMATCH
        remaining.shift()
        continue
      }
      if (role === 'assistant' || role === 'tool') continue
      return ORIGIN_MISMATCH
    }
    return role
  }
  return remaining.length > 0 ? ORIGIN_MISMATCH : null
}

/** What the resolver needs to know about a live turn. */
export interface ResolverTurnLike {
  participantId: string
  conversationId: string
  pendingCallIds: readonly string[]
  inFlight: boolean
}

/**
 * Pick a window id when the client omitted `conversation_id`
 * (Python `resolve_implicit_conversation_id`).
 *
 * The first request of a chat hashes its system text plus every user message,
 * so clients that open every chat with the same fixed preamble still get
 * distinct windows. Later turns of the same chat keep that id, because their
 * user messages start with the remembered first-request list. A request that
 * continues an in-flight turn (it carries that turn's tool call ids, or its
 * user list is exactly the turn's origin) takes the turn's window.
 */
export class OpenAIConversationResolver {
  private readonly origins = new Map<string, OpenAIOrigin>()

  /** Remembered origins, oldest first. */
  snapshot(): Array<{ participantId: string; conversationId: string; origin: OpenAIOrigin }> {
    return [...this.origins.entries()].map(([key, origin]) => {
      const separator = key.indexOf('\0')
      return {
        participantId: key.slice(0, separator),
        conversationId: key.slice(separator + 1),
        origin,
      }
    })
  }

  clear(): void {
    this.origins.clear()
  }

  resolve(
    participantId: string,
    messages: OpenAIMessageLike[],
    activeTurns: readonly ResolverTurnLike[] = [],
  ): string {
    const users = userFingerprintTexts(messages)
    for (const turn of activeTurns) {
      if (turn.participantId !== participantId) continue
      if (this.requestBelongsToTurn(messages, turn, users)) return turn.conversationId
    }
    const matched = this.longestOriginMatch(participantId, users, messages)
    if (matched !== null) {
      this.touch(participantId, matched)
      return matched
    }
    const conversationId = identityFingerprint(systemFingerprintText(messages), users)
    this.rememberOrigin(participantId, conversationId, users)
    return conversationId
  }

  private key(participantId: string, conversationId: string): string {
    return `${participantId}\0${conversationId}`
  }

  /** Mark a remembered origin as recently used. */
  private touch(participantId: string, conversationId: string): void {
    const key = this.key(participantId, conversationId)
    const origin = this.origins.get(key)
    if (origin === undefined) return
    this.origins.delete(key)
    this.origins.set(key, origin)
  }

  private requestBelongsToTurn(
    messages: OpenAIMessageLike[],
    turn: ResolverTurnLike,
    users: readonly string[],
  ): boolean {
    if (turn.pendingCallIds.length > 0) {
      const mentioned = toolCallIdsFromMessages(messages)
      return turn.pendingCallIds.some((id) => mentioned.has(id))
    }
    if (!turn.inFlight) return false
    const origin = this.origins.get(this.key(turn.participantId, turn.conversationId))
    return (
      origin !== undefined &&
      users.length === origin.length &&
      users.every((u, i) => u === origin[i])
    )
  }

  private longestOriginMatch(
    participantId: string,
    users: readonly string[],
    messages: OpenAIMessageLike[],
  ): string | null {
    let bestLength = -1
    let bestId: string | null = null
    for (const [key, origin] of this.origins.entries()) {
      const separator = key.indexOf('\0')
      if (key.slice(0, separator) !== participantId) continue
      if (users.length < origin.length || origin.some((text, i) => users[i] !== text)) continue
      const after = roleAfterOriginUsers(messages, origin)
      if (after === ORIGIN_MISMATCH) continue
      if (after !== null && after !== 'assistant' && after !== 'tool') continue
      if (origin.length > bestLength) {
        bestLength = origin.length
        bestId = key.slice(separator + 1)
      }
    }
    return bestId
  }

  private rememberOrigin(
    participantId: string,
    conversationId: string,
    origin: OpenAIOrigin,
  ): void {
    const key = this.key(participantId, conversationId)
    this.origins.delete(key)
    this.origins.set(key, origin)
    while (this.origins.size > OPENAI_ORIGIN_LIMIT) {
      const oldest = this.origins.keys().next().value
      if (oldest === undefined) break
      this.origins.delete(oldest)
    }
  }
}
