import { tr } from '@coworker/core'

export type SendFailureKey = 'telegram' | 'wecom' | 'weixin'

/**
 * A send whose outcome the channel has already put into words: the localized
 * `<channel>_failed` text, or a partial-delivery note.
 *
 * Whoever relays it must pass it on as is. In particular the placeholder
 * coordinator must not retry such a send as a normal one: the channel has
 * already settled what reached the recipient.
 */
export class ChannelDeliveryError extends Error {
  constructor(content: string) {
    super(content)
    this.name = 'ChannelDeliveryError'
  }
}

export function describeSendError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Report a failed send the way Python's channels do, with the localized
 * `<channel>_failed` text and the reason. A failure the channel already
 * described is passed on unchanged instead of being wrapped twice.
 */
export function sendFailedError(key: SendFailureKey, error: unknown): ChannelDeliveryError {
  if (error instanceof ChannelDeliveryError) return error
  return new ChannelDeliveryError(
    tr(`tool_result.communicate.${key}_failed`, { error: describeSendError(error) }),
  )
}
