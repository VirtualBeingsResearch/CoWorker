import os from 'node:os'
import path from 'node:path'
import { getLogger } from '@coworker/core'
import type { PluginLogger } from '@coworker/plugin-sdk'
import {
  attachmentDisplayName,
  type ChannelAccessGate,
  type ChannelRuntimeContext,
  type ChannelTrafficDraft,
} from '@coworker/channel-contracts'
import {
  ATTACHMENT_EXT_TO_MIME,
  ATTACHMENT_MIME_TO_EXT,
  resolveAttachmentMeta,
  safeAttachmentFilename,
  saveInboundAttachment,
} from './attachments.js'
import {
  UploadTracker,
  formatUploadToolResult,
  pushUploadStatus,
  resolveOutboundAttachmentPath,
  safeUploadError,
} from './outboundUpload.js'
import { ChannelActivityStore } from './activity.js'
import { DetailStore } from './detailStore.js'

const log = getLogger('channels.testContext')

export interface InMemoryChannelContextOptions {
  /** Channel id the context is labeled with. */
  readonly channelId: string
  /** Handler every published inbound message reaches. */
  readonly onInbound?: (
    message: Parameters<ChannelRuntimeContext['publishInbound']>[0],
  ) => Promise<void> | void
  /** Storage locations; defaults keep everything in the OS temporary directory. */
  readonly dataDir?: string
  readonly stateDir?: string
  readonly workspaceRoot?: string
  /** External abort signal the channel should stop on (defaults to a local controller). */
  readonly signal?: AbortSignal
}

/**
 * A self-contained `ChannelRuntimeContext` for tests and local harnesses:
 * everything is allowed, traffic and activity live in memory, and attachments
 * land under the given (or temporary) data directory. Production hosts build
 * their context through the channels provider instead.
 */
export function createInMemoryChannelContext(
  options: InMemoryChannelContextOptions,
): ChannelRuntimeContext & { trafficRows: ChannelTrafficDraft[] } {
  const trafficRows: ChannelTrafficDraft[] = []
  const access: ChannelAccessGate = {
    allows: () => true,
    deniedReplyMessage: () => 'inbound denied',
  }
  const activity = new ChannelActivityStore()
  // Attachment fallback outside the repository: the OS temporary directory,
  // so a test that forgets `dataDir` never litters the working tree.
  const dataDir = options.dataDir ?? path.join(os.tmpdir(), 'cw-inmem-channel-attachments')
  const signal = options.signal ?? new AbortController().signal
  return {
    trafficRows,
    channelId: options.channelId,
    signal,
    logger: log as unknown as PluginLogger,
    publishInbound: async (msg) => {
      const onInbound = options.onInbound
      if (!onInbound) throw new Error('no inbound handler configured for the test context')
      await onInbound(msg)
    },
    access,
    traffic: {
      record: (draft) => {
        trafficRows.push(draft)
      },
    },
    activity: {
      get: (participantId) => activity.activityFor(participantId),
      recordSent: (participantId) => activity.recordSent(participantId),
      recordReceived: (participantId) => activity.recordReceived(participantId),
    },
    attachments: {
      saveInbound: (opts) =>
        saveInboundAttachment({
          dataDir: opts.dataDir ?? dataDir,
          buffer: opts.buffer,
          filename: opts.filename,
          mediaType: opts.mediaType,
          ...(opts.inlineBase64LimitBytes !== undefined
            ? { inlineBase64LimitBytes: opts.inlineBase64LimitBytes }
            : {}),
        }),
      resolveOutboundPath: (rawPath) =>
        resolveOutboundAttachmentPath(rawPath, options.workspaceRoot),
      resolveMeta: (opts) => resolveAttachmentMeta(opts),
      safeFilename: (value, fallback) => safeAttachmentFilename(value, fallback),
      extToMime: ATTACHMENT_EXT_TO_MIME,
      mimeToExt: ATTACHMENT_MIME_TO_EXT,
    },
    uploads: {
      createTracker: () => new UploadTracker(),
      displayName: (attachment) => attachmentDisplayName(attachment),
      safeError: (error) => safeUploadError(error),
      formatToolResult: (opts) => formatUploadToolResult(opts),
      pushStatus: async (opts) => {
        await pushUploadStatus(options.onInbound ?? null, opts)
      },
    },
    storage: {
      pluginDataDir: dataDir,
      legacyStateDir: options.stateDir ?? '',
      workspaceRoot: options.workspaceRoot ?? '',
      openDetailStore: (subdir) =>
        new DetailStore(path.join(dataDir, 'channel_details', subdir ?? '')),
    },
    reportHealth: () => {},
  }
}
