import { tr } from '@coworker/core'

// The error class is a pure protocol primitive shared with channel plugins;
// the localization-aware helpers below stay in the base.
export { ChannelDeliveryError } from '@coworker/channel-contracts'

import { ChannelDeliveryError } from '@coworker/channel-contracts'

export type SendFailureKey = 'telegram' | 'wecom' | 'weixin'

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
