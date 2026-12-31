/**
 * The `channels:registry` service contract. Channels register a descriptor
 * (declarative metadata) plus an adapter (runtime behavior) and get unified
 * routing, access control, traffic audit, prompt contribution, and status.
 */

import { defineServiceToken, type Dispose } from '@coworker/plugin-sdk'
import type { ChannelAdapter, ChannelStatusSnapshot } from './adapter.js'
import type { ChannelDescriptor } from './descriptor.js'

/** Options a channel may pass at registration time. */
export interface RegisterChannelOptions {
  /**
   * Prompt instructions contributed under the single `core:prompt.instructions`
   * extension point; resolved deterministically so the shared prompt prefix
   * stays cache-stable across plugin start/stop races.
   */
  readonly promptInstructions?: () => string | readonly string[] | null | undefined
  /** Sort priority of the contributed prompt instructions (default `0`). */
  readonly promptPriority?: number
}

export interface ChannelService {
  register(
    descriptor: ChannelDescriptor,
    adapter: ChannelAdapter,
    options?: RegisterChannelOptions,
  ): Promise<Dispose>
  listDescriptors(): readonly ChannelDescriptor[]
  listStatuses(): readonly ChannelStatusSnapshot[]
}

export const CHANNEL_SERVICE = defineServiceToken<ChannelService>('channels:registry')
export const CHANNEL_SERVICE_SHORTCUT = 'channels' as const
