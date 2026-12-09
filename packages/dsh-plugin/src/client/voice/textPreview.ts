export interface VoiceTextMessage {
  id: string
  seq: number
  author: string
  text: string
}

export interface VoiceTextOverlayInput {
  hidden: boolean
  messages: readonly VoiceTextMessage[]
  openText: () => void
  closeText: () => void
}

export interface VisibleMessage extends VoiceTextMessage {
  expiresAt: number
}

const PREVIEW_DURATION_MS = 6_500
const MAX_VISIBLE_MESSAGES = 3

export function updateTextPreview(
  visible: readonly VisibleMessage[],
  watermark: number | undefined,
  messages: readonly VoiceTextMessage[],
  hidden: boolean,
  now: number,
): VisibleMessage[] {
  if (watermark === undefined || !hidden) return []
  const active = new Map(
    visible
      .filter((message) => message.expiresAt > now)
      .map((message) => [message.id, message.expiresAt]),
  )
  const byId = new Map<string, VisibleMessage>()
  for (const message of messages) {
    const expiresAt =
      active.get(message.id) ?? (message.seq > watermark ? now + PREVIEW_DURATION_MS : undefined)
    if (expiresAt !== undefined && message.text.trim())
      byId.set(message.id, { ...message, expiresAt })
  }
  return [...byId.values()].slice(-MAX_VISIBLE_MESSAGES)
}
