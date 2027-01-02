/**
 * The runtime context the host injects into `ChannelAdapter.start()`. It is
 * the only surface a channel needs from the base: unified inbound gating,
 * access policy, traffic accounting, the single activity store, attachment
 * sandboxing, upload tracking, storage locations, and health reporting.
 */

import type { IncomingAttachment } from '@coworker/contracts'
import type { PluginLogger } from '@coworker/plugin-sdk'
import type { ChannelHealthReport, InboundChannelMessage } from './adapter.js'

/** Directional access gate mirroring the host's channel access policy. */
export interface ChannelAccessGate {
  allows(
    direction: 'inbound' | 'outbound',
    participantId: string,
    channelOverride?: string,
  ): boolean
  /** Localized notice a channel sends back when the inbound policy rejects a sender. */
  deniedReplyMessage(): string
}

/** Draft of one traffic entry; the host fills `ts` and the default channel. */
export interface ChannelTrafficDraft {
  direction: 'inbound' | 'outbound'
  participant_id: string
  status: 'received' | 'sent' | 'denied' | 'failed' | 'duplicate'
  source?: string
  reason?: string
  conversation_id?: string | null
  actor?: string
  actor_name?: string
}

export interface ChannelTrafficSink {
  record(entry: ChannelTrafficDraft): void
}

export interface ChannelActivityPoint {
  last_sent_at: string | null
  last_received_at: string | null
}

/** The host's single activity store, shared by every channel in the process. */
export interface ChannelActivitySink {
  get(participantId: string): ChannelActivityPoint
  recordSent(participantId: string): void
  recordReceived(participantId: string): void
}

/** Sandboxed attachment storage for inbound saves and outbound sends. */
export interface ChannelAttachmentSandbox {
  saveInbound(options: {
    dataDir?: string
    buffer: Buffer
    filename: string
    mediaType: string
    inlineBase64LimitBytes?: number
  }): IncomingAttachment
  /** Resolves an outbound attachment path inside the caller's workspace sandbox. */
  resolveOutboundPath(rawPath: string): string
  resolveMeta(options: {
    buffer: Buffer
    preferredFilename?: string | null
    contentDisposition?: string | null
    contentType?: string | null
    fallbackBasename: string
    fallbackExt?: string | null
    fallbackMime?: string | null
  }): { filename: string; mediaType: string }
  safeFilename(value: string, fallback?: string): string
  readonly extToMime: Readonly<Record<string, string>>
  readonly mimeToExt: Readonly<Record<string, string>>
}

/** Background upload tracker for outbound attachments sent asynchronously. */
export interface UploadTrackerHandle {
  readonly signal: AbortSignal
  readonly activeCount: number
  schedule(operation: (signal: AbortSignal) => Promise<void>): void
  drain(): Promise<void>
  cancel(): Promise<void>
}

/** Upload status helpers a channel uses to report async attachment delivery. */
export interface ChannelUploadContext {
  createTracker(): UploadTrackerHandle
  displayName(attachment: Record<string, unknown>): string
  safeError(error: unknown): string
  formatToolResult(options: {
    participant: string
    textSent: boolean
    started: readonly string[]
    rejected: ReadonlyArray<readonly [string, string]>
    sentKey: string
    failedKey: string
    translate?: (key: string, params?: Record<string, unknown>) => string
  }): { isError: boolean; content: string }
  pushStatus(options: {
    channel: string
    participantId: string
    conversationId?: string | null
    notice: string
    label: string
  }): Promise<void>
}

/** Folded-prompt detail store for long inbound channel text. */
export interface ChannelDetailStoreHandle {
  detailPath(key: string): string
  writeDetail(key: string, text: string): string
  readDetail?(key: string): string | null
}

export interface ChannelStorageContext {
  /** Per-plugin data directory (channel state files live here). */
  readonly pluginDataDir: string
  /** Legacy channel state directory (`memory` state dir of the previous layout). */
  readonly legacyStateDir: string
  /** Main-line workspace root for attachment sandboxing. */
  readonly workspaceRoot: string
  openDetailStore(subdir?: string): ChannelDetailStoreHandle
}

/**
 * Everything the host hands a channel when its adapter starts. `publishInbound`
 * is the single inbound pipeline: access check → empty-message drop → progress
 * placeholder → `onInbound` → traffic record → single-store activity record.
 */
export interface ChannelRuntimeContext {
  readonly channelId: string
  readonly signal: AbortSignal
  readonly logger: PluginLogger
  publishInbound(msg: InboundChannelMessage): Promise<void>
  readonly access: ChannelAccessGate
  readonly traffic: ChannelTrafficSink
  readonly activity: ChannelActivitySink
  readonly attachments: ChannelAttachmentSandbox
  readonly uploads: ChannelUploadContext
  readonly storage: ChannelStorageContext
  reportHealth(report: ChannelHealthReport): void
}
