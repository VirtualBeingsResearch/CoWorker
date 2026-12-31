import { tr } from '@coworker/core'

// Pure protocol primitives live in `@coworker/channel-contracts`; the base
// keeps only the localization-aware helpers its own flows need.
export { ChannelDeliveryError, describeSendError } from '@coworker/channel-contracts'

import { ChannelDeliveryError, describeSendError } from '@coworker/channel-contracts'

/**
 * Report a failed send with the generic localized `<channel>` notice. Channel
 * plugins that already describe their own failures construct
 * `ChannelDeliveryError` directly; this helper is for base-side sends naming a
 * channel by its display name.
 */
export function sendFailedError(channelDisplayName: string, error: unknown): ChannelDeliveryError {
  if (error instanceof ChannelDeliveryError) return error
  return new ChannelDeliveryError(
    tr('tool_result.communicate.channel_failed', {
      channel: channelDisplayName,
      error: describeSendError(error),
    }),
  )
}
